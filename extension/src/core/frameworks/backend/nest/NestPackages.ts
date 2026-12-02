import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';

// Source text that can bind an HTTP layer or reshape routes from a Nest package: global enhancer
// providers (APP_* tokens), middleware consumers, useGlobal*/addGlobal* calls, the application
// config / HTTP adapter (getInstance().use(...)), RouterModule and global prefix/versioning.
const hooks = new RegExp([
  /\bAPP_[A-Z_]+\b/, /\bMiddlewareConsumer\b/, /\bconfigure\s*\(\s*consumer\b/, /\.forRoutes\s*\(/,
  /\buseGlobal\w+/, /\baddGlobal\w+/, /\bApplicationConfig\b/, /\bHttpAdapterHost\b/, /\bgetInstance\s*\(/,
  /\bRouterModule\b/, /\bsetGlobalPrefix\b/, /\benableVersioning\b/,
].map(pattern => pattern.source).join('|'));
const specifiers = /(?:\brequire\s*\(\s*|\bimport\s*\(\s*|\bfrom\s*|\bimport\s+)["']([^"']+)["']/g;
// require(expr) / import(expr) whose target is not a string literal cannot be followed.
const dynamicLoad = /\brequire\s*\(\s*(?!["'][^"']*["']\s*\))|\bimport\s*\(\s*(?!["'][^"']*["']\s*\))/;
// The framework itself: its modules are resolved by the adapter.
const framework = new Set(['@nestjs/common', '@nestjs/core']);
const builtins = new Set(builtinModules);
const fileLimit = 4000;
const byteLimit = 32 * 1024 * 1024;
const packageLimit = 2000;
const extensions = ['', '.js', '.cjs', '.mjs', '.json', '/index.js', '/index.cjs', '/index.mjs', '/index.json'];

type Stamp = string;
type Verdict = { inert: boolean; inputs: Map<string, Stamp> };
const cache = new Map<string, Verdict>();

function stamp(path: string): Stamp {
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    return info ? JSON.stringify([info.isSymbolicLink(), info.size, info.mtimeMs, info.ctimeMs]) : 'missing';
  } catch {
    return 'unreadable';
  }
}

export function packageName(specifier: string) {
  if (/^(?:node:|\.|\/)/.test(specifier)) return;
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  return name && !builtins.has(name) && /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) ? name : undefined;
}

// Node module resolution: the nearest node_modules/<name> above the importing directory.
export function installedPackage(from: string, name: string) {
  for (let directory = resolve(from); ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules', name);
    if (statSync(join(candidate, 'package.json'), { throwIfNoEntry: false })?.isFile()) {
      try {
        return realpathSync(candidate);
      } catch {
        return;
      }
    }
    if (dirname(directory) === directory) return;
  }
}

type Manifest = {
  main?: unknown; exports?: unknown;
  dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; optionalDependencies?: Record<string, string>;
};

function manifest(directory: string): Manifest | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return;
  }
}

const dependencyNames = (pkg: Manifest) => [pkg.dependencies, pkg.peerDependencies, pkg.optionalDependencies]
  .flatMap(deps => deps && typeof deps === 'object' ? Object.keys(deps) : []);

function nestAware(pkg: Manifest) {
  return dependencyNames(pkg).some(name => framework.has(name));
}

// Every string target of an exports value, under any condition (require, import, node, default, ...).
function targets(value: unknown, out: string[] = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(item => targets(item, out));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => targets(item, out));
  return out;
}

// The files Node may load for `<name><subpath>`: the matching exports entry under every
// condition, else main / index.js (for ".") or the subpath file. Undefined when unresolvable.
function entryFiles(pkg: Manifest, subpath: string): string[] | undefined {
  const exported = pkg.exports;
  if (exported !== undefined && exported !== null) {
    const keyed = typeof exported === 'object' && !Array.isArray(exported) &&
      Object.keys(exported).some(key => key.startsWith('.'));
    const map = keyed ? exported as Record<string, unknown> : { '.': exported };
    if (subpath in map) return targets(map[subpath]);
    for (const [key, value] of Object.entries(map)) {
      const star = key.indexOf('*');
      if (star < 0 || !subpath.startsWith(key.slice(0, star)) || !subpath.endsWith(key.slice(star + 1)) ||
          subpath.length < key.length - 1) continue;
      const match = subpath.slice(star, subpath.length - (key.length - star - 1));
      return targets(value).map(target => target.split('*').join(match));
    }
    return;
  }
  if (subpath !== '.') return [subpath];
  return [typeof pkg.main === 'string' && pkg.main ? pkg.main : './index.js'];
}

/**
 * True only when the runtime code Node loads for `specifier` from an installed package has no
 * source that can register guards, interceptors, pipes, filters, middleware or route prefixes.
 * Anything the scan cannot follow (symlinks, files outside the package, dynamic or unresolvable
 * loads, other Nest-aware packages, limits) makes the package not inert.
 * Every file the verdict depends on is added to `inputs` for index freshness.
 */
export function inertPackage(from: string, specifier: string, inputs?: Set<string>): boolean {
  const name = packageName(specifier);
  const directory = name && installedPackage(from, name);
  if (!name || !directory) return false;
  const subpath = '.' + specifier.slice(name.length);
  const key = JSON.stringify([directory, subpath]);
  const known = cache.get(key);
  if (known && [...known.inputs].every(([path, value]) => stamp(path) === value)) {
    for (const path of known.inputs.keys()) inputs?.add(path);
    return known.inert;
  }
  const verdict: Verdict = { inert: false, inputs: new Map() };
  verdict.inert = scan(directory, name, subpath, path => verdict.inputs.set(path, stamp(path)));
  cache.set(key, verdict);
  for (const path of verdict.inputs.keys()) inputs?.add(path);
  return verdict.inert;
}

function scan(directory: string, name: string, subpath: string, use: (path: string) => void): boolean {
  use(join(directory, 'package.json'));
  const pkg = manifest(directory);
  const entries = pkg && entryFiles(pkg, subpath);
  if (!pkg || !entries?.length) return false;
  const inside = (path: string) => path.startsWith(directory + sep);
  const budget = { files: fileLimit, bytes: byteLimit };
  const seen = new Set<string>();
  const queue: string[] = [];
  // A relative load resolved like Node's CommonJS resolver; false when it cannot be followed.
  const load = (base: string, request: string) => {
    const target = resolve(base, request);
    if (!inside(target)) return false;
    for (const extension of extensions) {
      const candidate = target + extension;
      use(candidate);
      let info;
      try {
        info = lstatSync(candidate, { throwIfNoEntry: false });
      } catch {
        continue;
      }
      if (!info?.isFile() && !info?.isSymbolicLink()) continue;
      if (info.isSymbolicLink() || realpathSync(candidate) !== candidate) return false;
      if (!seen.has(candidate)) {
        seen.add(candidate);
        queue.push(candidate);
      }
      return true;
    }
    return false;
  };
  if (!entries.every(entry => load(directory, entry))) return false;
  const dependencies = new Set<string>();
  while (queue.length) {
    const file = queue.shift()!;
    if (!/\.(?:[cm]?js|json)$/.test(file)) return false;
    const size = statSync(file).size;
    if (--budget.files < 0 || (budget.bytes -= size) < 0) return false;
    if (file.endsWith('.json')) continue;
    const text = readFileSync(file, 'utf8');
    if (hooks.test(text) || dynamicLoad.test(text)) return false;
    for (const match of text.matchAll(specifiers)) {
      const request = match[1];
      if (request.startsWith('.') || request.startsWith('/')) {
        if (!load(dirname(file), request)) return false;
        continue;
      }
      if (request.startsWith('node:')) continue;
      const dependency = packageName(request);
      if (!dependency) {
        if (builtins.has(request.split('/')[0])) continue;
        return false;
      }
      if (!framework.has(dependency)) dependencies.add(dependency);
    }
  }
  // Another package can re-export a module that binds layers. A Nest-aware one, or one whose
  // declared dependencies reach a Nest-aware package, is not followed: the module is not inert.
  for (const dependency of [...dependencies].sort()) {
    if (dependency === name) return false;
    const location = installedPackage(directory, dependency);
    if (!location) return false;
    if (reachesNest(location, use)) return false;
  }
  return true;
}

function reachesNest(start: string, use: (path: string) => void) {
  const seen = new Set<string>([start]);
  const queue = [start];
  while (queue.length) {
    const directory = queue.shift()!;
    use(join(directory, 'package.json'));
    const pkg = manifest(directory);
    if (!pkg || nestAware(pkg)) return true;
    for (const name of dependencyNames(pkg)) {
      const location = installedPackage(directory, name);
      if (!location || seen.has(location)) continue;
      if (seen.size >= packageLimit) return true;
      seen.add(location);
      queue.push(location);
    }
  }
  return false;
}
