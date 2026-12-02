import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';

// Source text that can bind an HTTP layer or reshape routes from a Nest package: global enhancer
// providers (APP_* tokens, or a fragment of one), middleware consumers and NestModule.configure,
// useGlobal*/addGlobal* calls, the application config / HTTP adapter (getInstance().use(...)),
// RouterModule and global prefix/versioning.
const hooks = new RegExp([
  /\bAPP_[A-Z_]*/, /\bMiddlewareConsumer\b/, /\bconfigure\s*(?:\([^()]*\)\s*\{|[:=])/, /\bforRoutes\b/,
  /\buseGlobal\w+/, /\baddGlobal\w+/, /\bApplicationConfig\b/, /\bHttpAdapterHost\b/, /\bgetInstance\s*\(/,
  /\bRouterModule\b/, /\bsetGlobalPrefix\b/, /\benableVersioning\b/,
].map(pattern => pattern.source).join('|'));
// A quoted "from" is a string, not an import clause.
const specifiers = /(?:\brequire\s*\(\s*|\bimport\s*\(\s*|(?<!["'`]\s*)\bfrom\s*|\bimport\s+)["']([^"'\n]+)["']/g;
// Loads the scan cannot follow: require used other than as require("literal") (an alias,
// require(expr)), import(expr), createRequire, eval / Function on anything but string literals
// (whose code is then part of the scanned text) or aliased, and the module loader internals.
const literalRequire = /^\s*\(\s*["'][^"']*["']\s*\)|^\s*\.\s*(?:resolve|main)\b/;
// A call whose arguments are not all plain string literals.
const opaqueCall = String.raw`\s*\((?!\s*(?:["'][^"'\n]*["']\s*,\s*)*["'][^"'\n]*["']\s*\))`;
const opaqueLoad = new RegExp([
  /\bimport\s*\(\s*(?!["'][^"']*["']\s*\))/.source, /\bcreateRequire\b/.source,
  String.raw`\b(?:eval|Function)${opaqueCall}`, /\beval\b(?!\s*\()/.source, /[=:,(]\s*Function\s*[;,)\n]/.source,
  /\.constructor\s*\(/.source, /\bmodule\.constructor\b/.source, /\bmodule\s*\[/.source, /\b_load\b/.source,
  /\b_resolveFilename\b/.source, /\bprocess\.(?:binding|dlopen)\b/.source, /\bdlopen\b/.source,
].join('|'));
// The framework itself: its modules are resolved by the adapter, not followed. @nestjs/core
// exports the enhancer tokens, so every binding of it must be a plain `name.member` access.
const framework = new Set(['@nestjs/common', '@nestjs/core']);
const builtins = new Set(builtinModules);
const fileLimit = 4000;
const byteLimit = 32 * 1024 * 1024;

type Stamp = string;
type Verdict = { inert: boolean; inputs: Map<string, Stamp> };
const cache = new Map<string, Verdict>();

// lstat plus the resolved location, so retargeting a link anywhere on the path changes the stamp.
export function pathStamp(path: string): Stamp {
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return 'missing';
    let target = '';
    try {
      target = realpathSync(path);
    } catch {
      target = 'dangling';
    }
    return JSON.stringify([info.isSymbolicLink(), info.size, info.mtimeMs, info.ctimeMs, target]);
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

// Node module resolution: the nearest node_modules/<name> above the importing directory. Every
// candidate looked at is reported to `use`, so adding, removing or retargeting a link is noticed.
export function installedPackage(from: string, name: string, use?: (path: string) => void) {
  for (let directory = resolve(from); ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules', name);
    use?.(join(candidate, 'package.json'));
    if (statSync(join(candidate, 'package.json'), { throwIfNoEntry: false })?.isFile()) {
      use?.(candidate);
      try {
        return realpathSync(candidate);
      } catch {
        return;
      }
    }
    if (dirname(directory) === directory) return;
  }
}

type Manifest = { main?: unknown; exports?: unknown };

function manifest(directory: string): Manifest | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return;
  }
}

// Every string target of an exports value, under any runtime condition (require, import, node,
// default, ...). `types` only points TypeScript at declarations; Node never loads it.
function targets(value: unknown, out: string[] = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(item => targets(item, out));
  else if (value && typeof value === 'object') {
    Object.entries(value).forEach(([condition, item]) => condition !== 'types' && targets(item, out));
  }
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

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Every `require` must be a literal call, and every binding of @nestjs/core a plain
// `name.member` access; anything else (aliases, computed members, re-exports) is unknown.
function opaque(text: string) {
  if (opaqueLoad.test(text)) return true;
  for (const match of text.matchAll(/\brequire\b/g)) {
    if (/\btypeof\s+$/.test(text.slice(Math.max(0, match.index - 12), match.index))) continue;
    const after = text.slice(match.index + 'require'.length);
    // Prose in a comment or string ("routes that require authentication") is not a load.
    if (/^[ \t]+(?!in(?:stanceof)?\b)[A-Za-z]/.test(after)) continue;
    // The string "require" alone loads nothing; computed module[...] access is unknown above.
    const quote = text[match.index - 1];
    if (/["'`]/.test(quote ?? '') && after[0] === quote) continue;
    if (!literalRequire.test(after)) return true;
  }
  const core = /["']@nestjs\/core["']/g;
  const loads = [...text.matchAll(core)].length;
  if (!loads) return false;
  const quoted = `["']@nestjs/core["']`;
  const names: string[] = [];
  let bound = 0;
  let rest = text;
  const forms = [
    new RegExp(`\\b(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*(?:[\\w$.]+\\(\\s*)?require\\(\\s*${quoted}\\s*\\)\\s*\\)?`, 'g'),
    new RegExp(`\\b(?:const|let|var)\\s*\\{[\\w$\\s,:]*\\}\\s*=\\s*require\\(\\s*${quoted}\\s*\\)`, 'g'),
    new RegExp(`\\bimport\\s+(?:([\\w$]+)\\s*,?\\s*)?(?:\\{[\\w$\\s,]*\\}\\s*)?from\\s*${quoted}`, 'g'),
    new RegExp(`\\bimport\\s*\\*\\s*as\\s+([\\w$]+)\\s+from\\s*${quoted}`, 'g'),
  ];
  for (const form of forms) {
    rest = rest.replace(form, (_all, name?: string) => {
      bound++;
      if (name) names.push(name);
      return ' ';
    });
  }
  if (bound !== loads) return true;
  return names.some(name => [...rest.matchAll(new RegExp(`(?<![\\w$.])${escape(name)}(?![\\w$])`, 'g'))]
    .some(use => !/^\s*\.\s*[A-Za-z_$]/.test(rest.slice(use.index + name.length))));
}

/**
 * True only when every file Node can load for `specifier` from an installed package, including
 * the JavaScript of the packages it loads, is scanned and has no source that can register guards,
 * interceptors, pipes, filters, middleware or route prefixes. Anything the scan cannot follow
 * (symlinked files, loads leaving a package, aliased or computed loads, computed access to
 * @nestjs/core, native or non-JS files, limits) makes the package not inert.
 * Every path the verdict depends on is added to `inputs` for index freshness.
 */
export function inertPackage(from: string, specifier: string, inputs?: Set<string>): boolean {
  const name = packageName(specifier);
  if (!name) return false;
  const links = new Map<string, Stamp>();
  const directory = installedPackage(from, name, path => links.set(path, pathStamp(path)));
  for (const path of links.keys()) inputs?.add(path);
  if (!directory) return false;
  const subpath = '.' + specifier.slice(name.length);
  const key = JSON.stringify([directory, subpath]);
  const known = cache.get(key);
  if (known && [...known.inputs].every(([path, value]) => pathStamp(path) === value)) {
    for (const path of known.inputs.keys()) inputs?.add(path);
    return known.inert;
  }
  const verdict: Verdict = { inert: false, inputs: new Map() };
  verdict.inert = scan(directory, subpath, path => verdict.inputs.set(path, pathStamp(path)));
  cache.set(key, verdict);
  for (const path of verdict.inputs.keys()) inputs?.add(path);
  return verdict.inert;
}

function scan(start: string, subpath: string, use: (path: string) => void): boolean {
  const budget = { files: fileLimit, bytes: byteLimit };
  const seen = new Set<string>();
  const queue: { file: string; root: string }[] = [];
  const packages = new Set<string>();

  // A file or directory load resolved like Node's CommonJS resolver; false when it cannot be followed.
  const add = (candidate: string, root: string): boolean | undefined => {
    use(candidate);
    let info;
    try {
      info = lstatSync(candidate, { throwIfNoEntry: false });
    } catch {
      return false;
    }
    if (!info) return;
    if (info.isSymbolicLink() || realpathSync(candidate) !== candidate) return false;
    if (!info.isFile()) return;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      queue.push({ file: candidate, root });
    }
    return true;
  };
  const load = (base: string, request: string, root: string, depth = 0): boolean => {
    const target = resolve(base, request);
    if (!target.startsWith(root + sep) || depth > 4) return false;
    for (const extension of ['', '.js', '.json', '.node', '.cjs', '.mjs']) {
      const found = add(target + extension, root);
      if (found !== undefined) return found;
    }
    // A directory: its own package.json main, then index.
    const nested = join(target, 'package.json');
    use(nested);
    if (statSync(nested, { throwIfNoEntry: false })) {
      const pkg = manifest(target);
      if (!pkg) return false;
      if (typeof pkg.main === 'string' && pkg.main) return load(target, pkg.main, root, depth + 1);
      if (pkg.main !== undefined) return false;
    }
    for (const index of ['index.js', 'index.json', 'index.node', 'index.cjs', 'index.mjs']) {
      const found = add(join(target, index), root);
      if (found !== undefined) return found;
    }
    return false;
  };
  const enter = (directory: string, sub: string) => {
    const key = JSON.stringify([directory, sub]);
    if (packages.has(key)) return true;
    packages.add(key);
    use(join(directory, 'package.json'));
    const pkg = manifest(directory);
    const entries = pkg && entryFiles(pkg, sub);
    return !!entries?.length && entries.every(entry => load(directory, entry, directory));
  };

  if (!enter(start, subpath)) return false;
  while (queue.length) {
    const { file, root } = queue.shift()!;
    if (!/\.(?:[cm]?js|json)$/.test(file)) return false;
    const size = statSync(file).size;
    if (--budget.files < 0 || (budget.bytes -= size) < 0) return false;
    if (file.endsWith('.json')) continue;
    const text = readFileSync(file, 'utf8');
    if (hooks.test(text) || opaque(text)) return false;
    for (const match of text.matchAll(specifiers)) {
      const request = match[1];
      if (request.startsWith('.') || request.startsWith('/')) {
        if (!load(dirname(file), request, root)) return false;
        continue;
      }
      if (request.startsWith('node:')) continue;
      const dependency = packageName(request);
      if (!dependency) {
        if (builtins.has(request.split('/')[0])) continue;
        return false;
      }
      if (framework.has(dependency)) continue;
      // Another package's code runs too: scan it under the same rules.
      const location = installedPackage(dirname(file), dependency, use);
      if (!location || !enter(location, '.' + request.slice(dependency.length))) return false;
    }
  }
  return true;
}
