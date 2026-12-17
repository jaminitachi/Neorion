import { statSync } from 'node:fs';
import { delimiter, isAbsolute, join, posix, relative, resolve } from 'node:path';

// The source directory of a package of another module, read the way the go command finds it without a network: the
// module root's vendor directory, else the module cache ($GOMODCACHE, each $GOPATH entry's pkg/mod, $HOME/go/pkg/mod).
// Only modules the go.mod requires are looked up. A replace directive is honoured: a local path is read in place, a
// module replacement at its own path and version. `display` names files in answers: the cache path from the module
// (`example.com/lib@v1.2.0/sub/file.go`), or the path relative to the module root for vendored and local sources.
// `root`: the directory of the module's root package (vendor/<module path> for a vendored module).
export type DependencyPackage = { dir: string; display: string; module: string; label: string; root: string };

type Requirement = { path: string; version: string };
type Replacement = { from: string; fromVersion?: string; to: string; toVersion?: string };

export class GoModules {
  private readonly requires: Requirement[] = [];
  private readonly replaces: Replacement[] = [];

  constructor(private readonly root: string, manifest: string, private readonly env: NodeJS.ProcessEnv = process.env) {
    let block: string | undefined;
    for (const raw of manifest.split(/\r?\n/)) {
      const line = raw.replace(/\/\/.*$/, '').trim();
      if (!line) continue;
      if (block) {
        if (line === ')') block = undefined;
        else this.directive(block, line);
        continue;
      }
      const match = /^(require|replace)\s*(\(?)\s*(.*)$/.exec(line);
      if (!match) continue;
      if (match[2]) block = match[1];
      else this.directive(match[1], match[3]);
    }
  }

  private directive(kind: string, line: string) {
    const unquote = (word: string) => word.replace(/^"(.*)"$/, '$1');
    if (kind === 'require') {
      const [path, version] = line.split(/\s+/).map(unquote);
      if (path && version) this.requires.push({ path, version });
      return;
    }
    const [left, right] = line.split('=>').map(side => side.trim().split(/\s+/).filter(Boolean).map(unquote));
    if (left?.[0] && right?.[0]) this.replaces.push({ from: left[0], fromVersion: left[1], to: right[0], toVersion: right[1] });
  }

  // The required module holding an import path: the longest module path that is the path or a prefix of it.
  locate(importPath: string): DependencyPackage | undefined {
    const required = this.requires.filter(({ path }) => importPath === path || importPath.startsWith(path + '/'))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!required) return;
    const sub = importPath.slice(required.path.length).replace(/^\//, '');
    const vendored = join(this.root, 'vendor', ...importPath.split('/'));
    if (isDirectory(vendored)) {
      return { dir: vendored, display: posix.join('vendor', importPath), module: required.path, label: `${required.path} (vendor)`,
        root: join(this.root, 'vendor', ...required.path.split('/')) };
    }
    const replacement = this.replaces.find(({ from, fromVersion }) => from === required.path && (!fromVersion || fromVersion === required.version));
    if (replacement && /^(?:\.{1,2}(?:\/|$)|\/)/.test(replacement.to) || replacement && isAbsolute(replacement.to)) {
      const dir = resolve(this.root, replacement.to, ...sub ? sub.split('/') : []);
      if (!isDirectory(dir)) return;
      const inside = relative(this.root, dir).split('\\').join('/');
      const display = inside && !inside.startsWith('..') ? inside : posix.join(replacement.to, sub);
      return { dir, display, module: required.path, label: `${required.path} => ${replacement.to}`, root: resolve(this.root, replacement.to) };
    }
    if (replacement && !replacement.toVersion) return;
    const path = replacement ? replacement.to : required.path;
    const version = replacement?.toVersion ?? required.version;
    const versioned = `${escape(path)}@${escape(version)}`;
    for (const cache of this.caches()) {
      const dir = join(cache, ...versioned.split('/'), ...sub ? sub.split('/') : []);
      if (isDirectory(dir)) {
        return { dir, display: posix.join(`${path}@${version}`, sub), module: required.path, label: `${path}@${version}`,
          root: join(cache, ...versioned.split('/')) };
      }
    }
  }

  private caches() {
    const caches: string[] = [];
    if (this.env.GOMODCACHE) caches.push(this.env.GOMODCACHE);
    for (const entry of (this.env.GOPATH ?? '').split(delimiter)) if (entry) caches.push(join(entry, 'pkg', 'mod'));
    if (this.env.HOME) caches.push(join(this.env.HOME, 'go', 'pkg', 'mod'));
    return [...new Set(caches)];
  }
}

// Module cache path escaping: each upper-case letter becomes '!' and its lower-case form (golang.org/x/mod/module).
function escape(path: string) {
  return path.replace(/[A-Z]/g, letter => '!' + letter.toLowerCase());
}

function isDirectory(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}
