import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import Module, { builtinModules, createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { ts } from 'ts-morph';

// Is an installed package inert, i.e. can loading it bind no HTTP layer? The rule is deliberately
// coarse so that it does not depend on modelling Node's loader:
//  1. Node's own resolver (createRequire(<importing file>).resolve) picks the package directory,
//     plus the first existing node_modules/<name> directory (the ESM resolver's pick).
//  2. EVERY .js/.cjs/.mjs file, and every TypeScript source file (.ts/.tsx/.mts/.cts, not
//     declarations), under that directory (nested node_modules excluded) is read as plain text,
//     comments included. A hook pattern or an opaque-loader marker anywhere => not inert.
//  3. Every string literal in those files that Node could load (bare, #imports, relative,
//     absolute) is resolved the same way; the packages and files it reaches are scanned under the
//     same rules (@nestjs/common and @nestjs/core are the framework and are not followed).
//  4. Verdicts are re-validated against the stamp of every file, directory and lookup location read.
// Anything that cannot be resolved or exceeds the limits is not inert, and so is a package whose
// entry or any loaded file is not .js/.cjs/.mjs/.json (TypeScript source run through a loader or a
// bundler, whose resolution the scan does not model), or that names a relative file nothing answers.

// Source text that can bind an HTTP layer or reshape routes: global enhancer providers (APP_*
// tokens, or a fragment of one), middleware consumers and NestModule.configure, useGlobal*/
// addGlobal* calls, the application config / HTTP adapter, RouterModule and global prefix/versioning,
// enhancer metadata keys, and controller/route registration (Nest matches a package's routes too).
const hooks = new RegExp([
  /\bAPP_[A-Z_]*/, /\bMiddlewareConsumer\b/, /\bconfigure\s*(?:\([^()]*\)\s*\{|[:=])/, /\bforRoutes\b/,
  /\buseGlobal\w+/, /\baddGlobal\w+/, /\bApplicationConfig\b/, /\bHttpAdapterHost\b/, /\bgetInstance\s*\(/,
  /\bRouterModule\b/, /\bsetGlobalPrefix\b/, /\benableVersioning\b/,
  // Enhancer metadata written directly (Reflect.defineMetadata(GUARDS_METADATA, ...)), by name or value.
  /\b(?:GUARDS|INTERCEPTORS|PIPES|EXCEPTION_FILTERS)_METADATA\b/, /__(?:guards|interceptors|pipes|exceptionFilters)__/,
  // Controllers and routes the package registers (decorators as written in TypeScript and as
  // compiled, `(0, common_1.Get)(...)`), and route metadata written directly.
  /\b(?:Controller|Get|Post|Put|Delete|Patch|Options|Head|All|Search)\s*\)?\s*\(/, /\bRequestMapping\b/,
  /\b(?:PATH|METHOD|VERSION|HOST)_METADATA\b/, /\b(?:defineMetadata|SetMetadata)\s*\)?\s*\(\s*["'`](?:path|method)["'`]/,
].map(pattern => pattern.source).join('|'));

// Loads or code the scan cannot follow, matched anywhere in the text (strings and comments too):
// eval, Function (other than the literal `Function("return this")` global lookup), dynamic
// import(), createRequire and the module loader internals (including custom extensions and loader
// hooks), the builtins that compile or evaluate code (vm, module, inspector, repl), computed access
// to module / process / the global object, and a computed or called `constructor` (which reaches
// Function).
const opaqueLoad = new RegExp([
  /\beval\b/, /\bFunction\s*\(/, /[=:,(?[]\s*Function\s*[;,)\]\n]/, /\bFunction\s*\.\s*(?:apply|call|bind)\b/,
  /\.constructor\s*\(/, /["'`]constructor["'`]\s*\]/, /\bimport\s*\(/,
  /\bcreateRequire\b/, /\bgetBuiltinModule\b/, /\bmainModule\b/, /\bmodule\s*\[/, /\bmodule\s*\.\s*(?:constructor|paths|parent|children)\b/,
  /\b_load\b/, /\b_resolveFilename\b/, /\b_compile\b/, /\b_initPaths\b/, /\bprocess\s*\[/,
  /\bprocess\.(?:binding|_linkedBinding|dlopen)\b/, /\bdlopen\b/, /\bglobal(?:This)?\s*\[/,
  /\b_extensions\b/, /\bregisterHooks\b/,
  // The builtins that compile or evaluate code, or hook the loader, loaded by name (comments may
  // sit between the keyword and the string).
  /(?:\brequire\s*\(|\bfrom|\bimport)(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*["'`](?:node:)?(?:vm|module|inspector|inspector\/promises|repl)["'`]/,
].map(pattern => pattern.source).join('|'));
const globalLookup = /\bFunction\s*\(\s*(["'])return this\1\s*\)/g;
// require("literal"), require.resolve(...) (loads nothing), and `require.main ===` comparisons.
const literalRequire = /^\s*\(\s*["'][^"'\\]*["']\s*\)|^\s*\.\s*resolve\b|^\s*\.\s*main\s*[!=]==?/;
// The framework itself: the adapter models it, so its modules are not followed. @nestjs/core
// exports the enhancer tokens, so every binding of it must be a plain `name.member` access.
const framework = new Set(['@nestjs/common', '@nestjs/core']);
const builtins = new Set(builtinModules);
const scripts = /\.(?:js|cjs|mjs)$/;
// Workspace packages often ship TypeScript source; it is scanned like JavaScript.
const sources = /(?<!\.d)\.(?:ts|tsx|mts|cts)$/;
const loadable = /\.(?:js|cjs|mjs|json)$/;
const fileLimit = 12000;
const byteLimit = 64 * 1024 * 1024;
const entryLimit = 60000;

type Stamp = string;
type Inputs = Map<string, Stamp>;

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

const nameShape = /^(?:@[\w.~-]+\/)?[\w.~-]+$/;

// The package name of a bare specifier (not a builtin, relative, absolute or #import).
function bareName(specifier: string) {
  if (/^(?:node:|\.|\/|#)/.test(specifier) || builtins.has(specifier)) return;
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  return name && nameShape.test(name) ? name : undefined;
}

export function packageName(specifier: string) {
  const name = bareName(specifier);
  return name && !builtins.has(name) ? name : undefined;
}

const valid = (inputs: Inputs) => [...inputs].every(([path, stamp]) => pathStamp(path) === stamp);

// --- per-file text scan (cached by the file's own stamp) ---

type FileScan = { stamp: Stamp; ok: boolean; size: number; specifiers: string[] };
const files = new Map<string, FileScan>();

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Every `require` must be a literal call, and every binding of @nestjs/core a plain
// `name.member` access; anything else (aliases, computed members, re-exports) is unknown.
function opaque(text: string) {
  if (opaqueLoad.test(text.replace(globalLookup, ' '))) return true;
  for (const match of text.matchAll(/\brequire\b/g)) {
    if (/\btypeof\s+$/.test(text.slice(Math.max(0, match.index - 12), match.index))) continue;
    const after = text.slice(match.index + 'require'.length);
    // Prose in a comment or string ("routes that require authentication") is not a load.
    if (/^[ \t]+(?!in(?:stanceof)?\b)[A-Za-z]/.test(after)) continue;
    // The string "require" alone loads nothing: eval, Function and computed module/global
    // access, the only ways to turn it into a load, are opaque above.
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

// `arguments` outside any non-arrow function is the CommonJS wrapper's (exports, require, module,
// ...). Parsed, because inside a function it is that function's own and harmless. A file the
// parser cannot read cleanly counts as using it.
function wrapperArguments(file: string, text: string) {
  if (!/\barguments\b/.test(text)) return false;
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : sources.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind);
  if ((source as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) return true;
  const stack: [ts.Node, boolean][] = [[source, false]];
  while (stack.length) {
    const [node, inside] = stack.pop()!;
    if (!inside && ts.isIdentifier(node) && node.text === 'arguments') return true;
    const own = ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
    // A method's computed name and decorators are evaluated in the enclosing scope.
    const outer = own ? new Set<ts.Node>([(node as ts.FunctionLikeDeclaration).name as ts.Node,
      ...(ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [])].filter(Boolean)) : undefined;
    ts.forEachChild(node, child => {
      stack.push([child, inside || (own && !outer!.has(child))]);
    });
  }
  return false;
}

const unescape = (text: string) => text.replace(/\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|([\s\S]))/g,
  (_all, hex?: string, braced?: string, unicode?: string, other?: string) => {
    const code = hex ?? braced ?? unicode;
    if (code) {
      try {
        return String.fromCodePoint(parseInt(code, 16));
      } catch {
        return '';
      }
    }
    return other === '\n' ? '' : ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' } as Record<string, string>)[other!] ?? other!;
  });
// Every quoted run on a line, starting at every quote (so a stray apostrophe in a comment cannot
// hide the next literal), that has the shape of a module specifier.
const quoted = /(?=(["'`])((?:(?!\1)[^\\\n]|\\.){1,512})\1)/g;
const specifierShape = /^(?:#[^\s]*|\.{1,2}(?:\/[^\s]*)?|\/[^\s]*|(?:@[\w.~-]+\/)?[\w.~-]+(?:\/[^\s]*)?)$/;

function scanFile(file: string): FileScan {
  const stamp = pathStamp(file);
  const known = files.get(file);
  if (known && known.stamp === stamp) return known;
  let scan: FileScan = { stamp, ok: false, size: 0, specifiers: [] };
  try {
    const text = readFileSync(file, 'utf8');
    scan.size = Buffer.byteLength(text);
    const specifiers = new Set<string>();
    for (const match of text.matchAll(quoted)) {
      if (match[1] === '`' && match[2].includes('${')) continue;
      const value = match[2].includes('\\') ? unescape(match[2]) : match[2];
      if (specifierShape.test(value)) specifiers.add(value);
    }
    scan = { stamp, size: scan.size, specifiers: [...specifiers],
      ok: !hooks.test(text) && !opaque(text) && !wrapperArguments(file, text) };
  } catch {
    // unreadable: not inert
  }
  files.set(file, scan);
  return scan;
}

// --- per-package directory walk (cached by the stamp of every directory and manifest) ---

type Walk = { inputs: Inputs; ok: boolean; scripts: string[]; entries: string[] };
const walks = new Map<string, Walk>();

// String targets of package.json main / exports / imports under every condition (`types` only
// points TypeScript at declarations). Wildcard patterns are covered by resolving the specifiers.
function targets(value: unknown, out: string[] = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(item => targets(item, out));
  else if (value && typeof value === 'object') {
    Object.entries(value).forEach(([condition, item]) => condition !== 'types' && targets(item, out));
  }
  return out;
}

function walk(root: string): Walk {
  const known = walks.get(root);
  if (known && valid(known.inputs)) return known;
  const result: Walk = { inputs: new Map(), ok: true, scripts: [], entries: [] };
  const use = (path: string) => result.inputs.set(path, pathStamp(path));
  use(root);
  const manifest = join(root, 'package.json');
  use(manifest);
  try {
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    if (pkg && typeof pkg === 'object') {
      if (typeof pkg.main === 'string' && pkg.main) result.entries.push(/^\.{0,2}\//.test(pkg.main) ? pkg.main : `./${pkg.main}`);
      for (const target of [...targets(pkg.exports), ...targets(pkg.imports)]) {
        if (!target.includes('*')) result.entries.push(target);
      }
      // Declared runtime dependencies are followed even when no scanned string names them.
      // devDependencies are not: nothing installs them for a dependency, and any load of one is a
      // string literal in a scanned file (followed) or a non-literal load (opaque).
      for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
        const declared = pkg[field];
        if (declared && typeof declared === 'object') {
          for (const name of Object.keys(declared)) if (packageName(name) === name) result.entries.push(name);
        }
      }
    }
  } catch {
    // no or unreadable package.json: Node falls back to index files, which are scanned anyway
  }
  let count = 0;
  const stack = [root];
  while (stack.length && result.ok) {
    const directory = stack.pop()!;
    use(directory);
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      result.ok = false;
      break;
    }
    for (const entry of entries) {
      if (++count > entryLimit || entry.isSymbolicLink()) {
        result.ok = false;
        break;
      }
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        // Nested packages are reached through their specifiers.
        if (entry.name !== 'node_modules') stack.push(path);
      } else if (entry.isFile() && (scripts.test(entry.name) || sources.test(entry.name))) result.scripts.push(path);
    }
  }
  result.scripts.sort();
  walks.set(root, result);
  return result;
}

// --- resolution through Node's resolver ---

type Target = { roots: string[]; file?: string } | 'skip' | 'unknown';

function clearResolverCache() {
  const cache = (Module as unknown as { _pathCache?: Record<string, unknown> })._pathCache;
  if (cache) for (const key of Object.keys(cache)) delete cache[key];
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return;
  }
};
const inside = (file: string, directory: string) => file.startsWith(directory + sep);

// The installed package directory holding a file: the segment after its last node_modules.
function owner(file: string) {
  const parts = file.split(sep);
  const index = parts.lastIndexOf('node_modules');
  if (index < 0) return;
  const length = parts[index + 1]?.startsWith('@') ? 2 : 1;
  if (index + 1 + length >= parts.length) return;
  const directory = parts.slice(0, index + 1 + length).join(sep);
  return statSync(directory, { throwIfNoEntry: false })?.isDirectory() ? directory : undefined;
}

function locate(fromDirectory: string, specifier: string, use: (path: string) => void, current?: string): Target {
  const require = createRequire(join(fromDirectory, '__neorion__.js'));
  let file: string | undefined;
  let failure: { code?: unknown } | undefined;
  try {
    file = require.resolve(specifier);
  } catch (error) {
    failure = (error ?? {}) as { code?: unknown };
  }
  if (file !== undefined && (builtins.has(file) || file.startsWith('node:'))) return 'skip';
  const resolved = file === undefined ? undefined : real(file);
  if (file !== undefined && !resolved) return 'unknown';
  const name = bareName(specifier);
  if (name) {
    const roots: string[] = [];
    let first: string | undefined;
    let containing: string | undefined;
    for (const directory of require.resolve.paths(specifier) ?? []) {
      use(directory);
      if (name.startsWith('@')) use(join(directory, name.split('/')[0]));
      const candidate = join(directory, name);
      if (!lstatSync(candidate, { throwIfNoEntry: false })) continue;
      use(candidate);
      const location = real(candidate);
      if (!location) return 'unknown';
      const isDirectory = statSync(location, { throwIfNoEntry: false })?.isDirectory();
      if (isDirectory && !first) first = location;
      if (isDirectory && resolved && !containing && inside(resolved, location)) containing = location;
    }
    if (resolved) {
      const root = containing ?? owner(resolved);
      if (!root) return 'unknown';
      roots.push(root);
      use(join(root, 'package.json'));
    } else if (failure?.code !== 'MODULE_NOT_FOUND' && !first) return 'unknown';
    // The ESM resolver takes the first existing node_modules/<name> directory.
    if (first && !roots.includes(first)) roots.push(first);
    return roots.length ? { roots, file: resolved } : 'skip';
  }
  if (!resolved) {
    // A relative/absolute path or #import nothing answers is never loaded; package.json import
    // targets under other conditions are resolved from the package root separately.
    // A relative file nothing answers may be one a TypeScript loader or bundler finds
    // (`./auth.module` for auth.module.ts): unknown.
    if (/^\.{1,2}\//.test(specifier)) return 'unknown';
    if (failure?.code === 'MODULE_NOT_FOUND' || failure?.code === 'ERR_PACKAGE_IMPORT_NOT_DEFINED') {
      if (!specifier.startsWith('#')) use(dirname(resolve(fromDirectory, specifier)));
      return 'skip';
    }
    return 'unknown';
  }
  if (current && inside(resolved, current)) return { roots: [current], file: resolved };
  const root = owner(resolved);
  return root ? { roots: [root], file: resolved } : 'unknown';
}

// --- closure ---

type Verdict = { inert: boolean; inputs: Inputs };
const verdicts = new Map<string, Verdict>();

function closure(start: Target, use: (path: string) => void): boolean {
  if (start === 'unknown') return false;
  if (start === 'skip') return false;
  const budget = { files: fileLimit, bytes: byteLimit };
  const roots = new Set<string>();
  const scanned = new Set<string>();
  const queue: { file: string; root: string }[] = [];
  const memo = new Map<string, Target>();

  const enterRoot = (root: string): boolean => {
    if (roots.has(root)) return true;
    roots.add(root);
    if (framework.has(frameworkName(root))) return true;
    const listing = walk(root);
    for (const path of listing.inputs.keys()) use(path);
    if (!listing.ok) return false;
    for (const file of listing.scripts) queue.push({ file, root });
    for (const entry of listing.entries) if (!follow(root, entry, root)) return false;
    return true;
  };
  const enterFile = (file: string, root: string) => {
    if (!scanned.has(file)) queue.push({ file, root });
  };
  const follow = (directory: string, specifier: string, root: string): boolean => {
    const key = `${directory}\0${specifier}`;
    let target = memo.get(key);
    if (!target) {
      target = locate(directory, specifier, use, root);
      memo.set(key, target);
    }
    if (target === 'skip') return true;
    if (target === 'unknown') return false;
    for (const next of target.roots) if (!enterRoot(next)) return false;
    // A file loaded outside the scripts walked (another extension, a nested node_modules path).
    if (target.file && !framework.has(frameworkName(target.roots[0]))) {
      if (!loadable.test(target.file)) return false;
      if (!target.file.endsWith('.json')) enterFile(target.file, owner(target.file) ?? target.roots[0]);
    }
    return true;
  };

  for (const root of start.roots) if (!enterRoot(root)) return false;
  if (start.file && !start.file.endsWith('.json')) {
    if (!loadable.test(start.file)) return false;
    enterFile(start.file, start.roots[0]);
  }
  while (queue.length) {
    const { file, root } = queue.shift()!;
    if (scanned.has(file)) continue;
    scanned.add(file);
    use(file);
    const scan = scanFile(file);
    if (!scan.ok || --budget.files < 0 || (budget.bytes -= scan.size) < 0) return false;
    for (const specifier of scan.specifiers) {
      const name = bareName(specifier);
      if (name && framework.has(name)) continue;
      if (!follow(dirname(file), specifier, root)) return false;
    }
  }
  return true;
}

// The package name a directory is installed under (node_modules/<name> or node_modules/@s/<name>).
function frameworkName(root: string) {
  const parts = root.split(sep);
  const index = parts.lastIndexOf('node_modules');
  return index < 0 ? '' : parts.slice(index + 1).join('/');
}

/**
 * True only when loading `specifier` from `from` (a directory of the importing app file) can bind
 * no HTTP layer: the package directories Node may load it from, and every package and file their
 * JavaScript names, are scanned in full and contain no hook pattern or opaque load. Every path the
 * verdict depends on is added to `inputs` for index freshness.
 */
export function inertPackage(from: string, specifier: string, inputs?: Set<string>): boolean {
  const name = packageName(specifier);
  if (!name || framework.has(name)) return false;
  clearResolverCache();
  const local: Inputs = new Map();
  const use = (path: string) => {
    if (!local.has(path)) local.set(path, pathStamp(path));
  };
  const start = locate(resolve(from), specifier, use);
  const key = JSON.stringify(typeof start === 'string' ? [start] : [...start.roots, start.file ?? '']);
  for (const path of local.keys()) inputs?.add(path);
  const known = verdicts.get(key);
  if (known && valid(known.inputs)) {
    for (const path of known.inputs.keys()) inputs?.add(path);
    return known.inert;
  }
  const verdict: Verdict = { inert: false, inputs: new Map() };
  verdict.inert = closure(start, path => {
    if (!verdict.inputs.has(path)) verdict.inputs.set(path, pathStamp(path));
  });
  verdicts.set(key, verdict);
  for (const path of verdict.inputs.keys()) inputs?.add(path);
  return verdict.inert;
}
