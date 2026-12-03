import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { FrameworkManifest } from './RouterProbe';

export type BackendFramework = 'nestjs' | 'fastapi' | 'gin';

const manifests = ['pyproject.toml', 'requirements.txt', 'Pipfile', 'setup.cfg', 'poetry.lock', 'uv.lock', 'Pipfile.lock'];

export function pythonManifests(directory: string) {
  try {
    return readdirSync(directory).filter(name => manifests.includes(name) || /^requirements.*\.txt$/.test(name)).sort();
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return [];
  }
}

export function readPythonManifest(directory: string, file: string) {
  try {
    const path = join(directory, file);
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) return readFileSync(path, 'utf8');
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

const lockfile = /^(?:poetry|uv)\.lock$/;
const ancestorLockfiles = ['poetry.lock', 'uv.lock'];

function exists(path: string) {
  try {
    return !!statSync(path, { throwIfNoEntry: false });
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return false;
  }
}

function real(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return;
  }
}

function isFile(path: string) {
  try {
    return !!statSync(path, { throwIfNoEntry: false })?.isFile();
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return false;
  }
}

function isDirectory(path: string) {
  try {
    return !!statSync(path, { throwIfNoEntry: false })?.isDirectory();
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return false;
  }
}

function posixRelative(from: string, to: string) {
  return relative(from, to).split(sep).join('/');
}

// Requirement-list files: one requirement per line, with pip options (-r, -e, ...).
const requirementList = /^(?:requirements?.*|requires|.*[-_.]requirements?)\.(?:txt|in)$/i;
const ancestorLevels = 3;

// The directory and the parents a project's declarations may live in, nearest first: up to three
// levels, never above a git checkout (a directory with a .git marker), the home directory or the
// filesystem root.
function declarationScope(directory: string) {
  const scope = [resolve(directory)];
  const home = resolve(homedir());
  while (scope.length <= ancestorLevels && !exists(join(scope[scope.length - 1], '.git'))) {
    const parent = dirname(scope[scope.length - 1]);
    if (parent === scope[scope.length - 1] || parent === home) break;
    scope.push(parent);
  }
  return scope;
}

function within(path: string, top: string) {
  return path === top || path.startsWith(top + sep);
}

function readFile(path: string) {
  return isFile(path) ? readPythonManifest(dirname(path), basename(path)) : undefined;
}

function requirementLines(content: string) {
  return content.replace(/\\\r?\n/g, ' ').split(/\r?\n/).map(line => line.replace(/(?:^|\s)#.*$/, '').trim()).filter(Boolean);
}

// A requirement-list file and the files it includes with -r/--requirement, recursively, inside top.
function requirementIncludes(file: string, top: string, seen: Set<string>) {
  if (seen.has(file) || seen.size > 64 || !within(file, top)) return;
  const content = readFile(file);
  if (content === undefined) return;
  seen.add(file);
  for (const line of requirementLines(content)) {
    const include = /^(?:-r|--requirements?)(?:\s*=\s*|\s+|(?=[^\s-]))(\S+)$/.exec(line)?.[1];
    if (include && !/^[a-z][\w+.-]*:/i.test(include)) requirementIncludes(resolve(dirname(file), include), top, seen);
  }
}

// String literals naming requirement-list files that setup.py reads (`open("requires.txt")`,
// `os.path.join(here, "..", "requirements/base.txt")`). Without one, a computed install_requires
// (`install_requires=get_install_requires(here)`) reads the conventional names.
function setupReads(content: string) {
  const names = new Set<string>();
  for (const match of content.matchAll(/(?<![\w])[rRbBuU]?(["'])([\w./-]+\.(?:txt|in))\1/g)) {
    if (requirementList.test(basename(match[2])) && !isAbsolute(match[2])) names.add(match[2].replace(/^\.\//, ''));
  }
  if (!names.size && /\binstall_requires\s*=\s*(?![\s\[(])/.test(content)) return ['requires.txt', 'requirements.txt'];
  return [...names];
}

// Requirement files named by `file:` directives: setup.cfg `install_requires = file: requirements.txt`
// and pyproject.toml `[tool.setuptools.dynamic] dependencies = {file = [...]}`.
function fileDirectives(file: string, content: string) {
  if (file === 'setup.cfg') {
    return [...content.matchAll(/^\s*install_requires\s*=\s*file:\s*(.+)$/gm)].flatMap(match => match[1].split(/[\s,]+/)).filter(Boolean);
  }
  const dynamic = /^\s*dependencies\s*=\s*\{[^}\n]*\bfile\s*=\s*(\[[^\]\n]*\]|"[^"\n]*")/m.exec(content)?.[1] ?? '';
  return [...dynamic.matchAll(/"([^"\n]+)"/g)].map(match => match[1]);
}

// The Python expression starting at index, up to a top-level `,`, closing bracket or line end.
function expressionAt(content: string, start: number) {
  let depth = 0;
  let index = start;
  for (; index < content.length; index++) {
    const char = content[index];
    if (char === '"' || char === "'") {
      const triple = content.startsWith(char.repeat(3), index);
      const end = content.indexOf(triple ? char.repeat(3) : char, index + (triple ? 3 : 1));
      if (end < 0) break;
      index = end + (triple ? 2 : 0);
    } else if (char === '#') {
      const end = content.indexOf('\n', index);
      if (end < 0) break;
      index = end - 1;
    } else if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char)) {
      if (!depth) break;
      depth--;
    } else if (!depth && (char === ',' || char === '\n' && content[index - 1] !== '\\' && content.slice(start, index).trim())) break;
  }
  return content.slice(start, index).replace(/#[^\n]*/g, '').trim();
}

// The expressions setup.py passes as install_requires (keyword arguments and dict entries), as written.
function installRequiresValues(content: string) {
  return [...content.matchAll(/^[^#\n]*?(?<![\w.])(?:install_requires\s*=|["']install_requires["']\s*:)/gm)]
    .map(match => expressionAt(content, match.index + match[0].length));
}

const stringLiteral = String.raw`[rRbBuU]?(?:"[^"\\\n]*"|'[^'\\\n]*')`;
const literalList = new RegExp(String.raw`^[\[(]\s*(?:${stringLiteral}\s*,\s*)*(?:${stringLiteral}\s*,?\s*)?[\])]$`);

// Whether every install_requires setup.py passes is a list of string literals, or a name bound once to
// one and never extended. Anything else (a call, a name built from calls, concatenation, `**kwargs`,
// exec/runpy-loaded helpers) cannot be evaluated exactly.
function installRequiresExact(content: string) {
  const values = installRequiresValues(content);
  if (!values.length) return !/\bsetup\s*\([^)]*\*\*/.test(content);
  return values.every(value => {
    if (literalList.test(value)) return true;
    if (!/^[A-Za-z_]\w*$/.test(value)) return false;
    const bindings = [...content.matchAll(new RegExp(String.raw`^\s*${value}\s*(?:\+?=|\.(?:append|extend|insert)\s*\()`, 'gm'))];
    if (bindings.length !== 1 || !/^\s*\w+\s*=/.test(bindings[0][0])) return false;
    return literalList.test(expressionAt(content, bindings[0].index + bindings[0][0].length));
  });
}

// Requirement-list names setup.py helpers conventionally read: requires*.txt, requirements*.txt.
const candidateList = /^(?:requires|requirements)[\w.-]*\.txt$/i;

function declarations(root: string) {
  const base = resolve(root);
  const scope = declarationScope(base);
  const top = scope[scope.length - 1];
  const seen = new Set<string>();
  const lists: string[] = [];
  const candidates: string[] = [];
  const own = pythonManifests(base);
  for (const name of own) if (requirementList.test(name)) lists.push(join(base, name));
  for (const name of ['setup.cfg', 'pyproject.toml']) {
    if (!own.includes(name)) continue;
    for (const target of fileDirectives(name, readPythonManifest(base, name) ?? '')) lists.push(resolve(base, target));
  }
  const setup = readPythonManifest(base, 'setup.py');
  if (setup !== undefined) {
    for (const name of setupReads(setup)) {
      const found = scope.map(directory => resolve(directory, name)).find(path => within(path, top) && isFile(path));
      if (found) lists.push(found);
    }
    // install_requires Neorion cannot evaluate: the requirement lists of the package directory and its
    // parents (up to the checkout, three levels) are candidate sources, nearest first.
    if (!installRequiresExact(setup)) {
      for (const directory of scope) {
        let names: string[];
        try {
          names = readdirSync(directory).filter(name => candidateList.test(name)).sort();
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          continue;
        }
        for (const name of names) if (isFile(join(directory, name))) candidates.push(join(directory, name));
      }
    }
  }
  for (const list of lists) requirementIncludes(list, top, seen);
  const inferred = new Set<string>();
  for (const list of candidates) {
    const found = new Set<string>(seen);
    requirementIncludes(list, top, found);
    for (const file of found) if (!seen.has(file)) inferred.add(file);
  }
  const files = setup !== undefined ? ['setup.py'] : [];
  const inferredPaths: string[] = [];
  for (const file of [...seen, ...inferred]) {
    const path = posixRelative(base, file);
    if (own.includes(path) || files.includes(path)) continue;
    files.push(path);
    if (inferred.has(file)) inferredPaths.push(path);
  }
  return { files, inferred: inferredPaths };
}

// Files a Python project's dependency declarations come from beyond its own manifests, relative to
// it (posix, `../` for a parent): setup.py, the requirement files setup.py or a `file:` directive reads
// (from the project directory or a parent inside the checkout), and the files requirement lists include
// with -r. Nearest and own files first. When setup.py computes install_requires, the requirement lists
// of its directory and parents follow as inferred sources (pythonInferredDeclarationPaths).
export function pythonDeclarationPaths(root: string) {
  return declarations(root).files;
}

// The paths of pythonDeclarationPaths that are only candidates: requirement lists near a setup.py whose
// install_requires cannot be evaluated exactly. A version read from them is inferred.
export function pythonInferredDeclarationPaths(root: string) {
  return declarations(root).inferred;
}

// Local directories that a directory's requirement lists install (`-e ./packages/server`,
// `./libs/core[extra]`), following -r includes; only inside the directory.
export function pythonEditableTargets(root: string) {
  const base = resolve(root);
  const seen = new Set<string>();
  for (const name of pythonManifests(base)) if (requirementList.test(name)) requirementIncludes(join(base, name), base, seen);
  const targets = new Set<string>();
  for (const file of seen) {
    for (const line of requirementLines(readFile(file) ?? '')) {
      const editable = /^(?:-e|--editable)(?:\s*=\s*|\s+)([^\s;#\[]+)/.exec(line)?.[1];
      const path = editable && !/^[a-z][\w+.-]*:/i.test(editable) ? editable : /^(\.{1,2}(?:\/[^\s;#\[]*)?)(?:\[[^\]]*\])?(?:\s|$)/.exec(line)?.[1];
      if (!path) continue;
      const target = resolve(dirname(file), path);
      if (target !== base && within(target, base) && isDirectory(target)) targets.add(target);
    }
  }
  return [...targets].sort((a, b) => a.localeCompare(b));
}

// Python manifests for a FastAPI root, relative to it: its own manifests, then the declarations it
// reads from elsewhere (pythonDeclarationPaths). A monorepo often keeps the backend in a
// subdirectory and its uv/poetry lockfile at the repository root, so when the root has no
// lockfile the uv.lock/poetry.lock files of its ancestors are listed too (nearest first) — only
// inside a git checkout (a directory with a .git marker), never above it, and never through a
// symlink that leaves the checkout. Whether an ancestor lock applies is decided by the caller.
export function pythonManifestPaths(root: string) {
  const own = pythonManifests(root);
  const files = [...own, ...pythonDeclarationPaths(root)];
  if (own.some(file => lockfile.test(file))) return files;
  const base = resolve(root);
  const chain: string[] = [];
  let top: string | undefined;
  for (let directory = base; ; directory = dirname(directory)) {
    chain.push(directory);
    if (exists(join(directory, '.git'))) {
      top = directory;
      break;
    }
    if (dirname(directory) === directory) break;
  }
  const repository = top && real(top);
  if (!repository) return files;
  for (const directory of chain.slice(1)) {
    for (const name of ancestorLockfiles) {
      const path = join(directory, name);
      const target = real(path);
      if (!target || !target.startsWith(repository + sep) || !statSync(target).isFile()) continue;
      files.push(relative(base, path).split('\\').join('/'));
    }
  }
  return files;
}

// Whether an ancestor lockfile path from pythonManifestPaths.
export function ancestorLockfile(file: string) {
  return file.includes('/') && lockfile.test(basename(file));
}

// Whether a manifest is a requirement list (or setup.cfg's install_requires lines), so a bare
// `fastapi>=0.100` line carries the specifier.
export function requirementLineManifest(file: string) {
  return requirementList.test(basename(file)) || basename(file) === 'setup.cfg';
}

export const ginModule = 'github.com/gin-gonic/gin';

export function ginRequirement(content: string) {
  const requires = /^(?:[ \t]*require[ \t]+([^\n(]+)|[ \t]*require[ \t]*\(([\s\S]*?)^\s*\))/gm;
  for (const match of content.matchAll(requires)) {
    const version = /^\s*github\.com\/gin-gonic\/gin[ \t]+(v[^\s]+)(?:\s|$)/m.exec(match[1] ?? match[2]);
    if (version) return version[1];
  }
}

export function backendFramework(directory: string, pkg?: FrameworkManifest | null): BackendFramework | undefined {
  if (typeof (pkg?.dependencies?.['@nestjs/core'] ?? pkg?.devDependencies?.['@nestjs/core']) === 'string') return 'nestjs';
  if (ginRequirement(readPythonManifest(directory, 'go.mod') ?? '')) return 'gin';
  const fastapi = declaresFastapi(directory);
  // A requirement file shared from a parent directory also reaches libraries: the package must build an app.
  if (fastapi === 'own' || fastapi === 'inherited' && fastapiImportDirectory(directory, true)) return 'fastapi';
}

// setup.py lists requirements as string literals; `name="fastapi"` is the package itself.
const setupRequirement = /(["'])\s*fastapi(?:\s*\[[^\]"'\n]*\])?\s*(?:[<>=~!;@][^"'\n]*)?\1/i;

// Whether a directory's manifests declare fastapi: 'own' when a file inside the directory does,
// 'inherited' when only a requirement file read from a parent directory does.
export function declaresFastapi(directory: string): 'own' | 'inherited' | undefined {
  let inherited = false;
  const { files, inferred } = declarations(directory);
  for (const file of [...pythonManifests(directory), ...files]) {
    // A requirement list only inferred as a setup.py source counts as inherited, like a parent's.
    const parent = file.startsWith('../') || inferred.includes(file);
    if (inherited && parent) continue;
    const content = readPythonManifest(directory, file) ?? '';
    if (file === 'setup.py') {
      if (content.split(/\r?\n/).some(line => !/^\s*#/.test(line) && setupRequirement.test(line) &&
          !/\bname\s*=\s*["']fastapi["']/i.test(line))) return 'own';
      continue;
    }
    if (content.split(/\r?\n/).some(line => !/^\s*#/.test(line) &&
        /(?:^|[\s"'=])fastapi(?=[\s"'[=<>~;!^]|$)/i.test(line))) {
      if (!parent) return 'own';
      inherited = true;
    }
  }
  return inherited ? 'inherited' : undefined;
}

const ignoredScanDirectories = new Set(['node_modules', 'vendor', 'dist', 'build', 'out', 'coverage', 'public', 'example', 'examples',
  'demo', 'demos', 'samples', 'docs', 'website', 'playground', 'playgrounds', 'storybook', 'venv', '__pycache__', 'site-packages']);
const importScanDirectories = 2048;
const importScanFiles = 4096;
const importScanBytes = 1 << 20;

// The first directory (breadth first, sorted) holding a Python module that imports from fastapi and
// builds an app (`FastAPI(`), or with routers also an `APIRouter(`. Bounded; skips dot, virtualenv,
// build and example directories and nested checkouts.
export function fastapiImportDirectory(root: string, appOnly: boolean): string | undefined {
  const build = appOnly ? /\bFastAPI[ \t]*\(/ : /\b(?:FastAPI|APIRouter)[ \t]*\(/;
  const home = resolve(homedir());
  const directories = [resolve(root)];
  let files = 0;
  for (let index = 0; index < directories.length && index < importScanDirectories; index++) {
    const directory = directories[index];
    if (index && directory === home) continue;
    let children;
    try {
      children = readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      continue;
    }
    for (const entry of children) {
      if (!entry.isFile() || !entry.name.endsWith('.py')) continue;
      if (++files > importScanFiles) return;
      const file = join(directory, entry.name);
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? Infinity) > importScanBytes) continue;
      const content = readPythonManifest(directory, entry.name) ?? '';
      if (/^[ \t]*from[ \t]+fastapi(?:\.[\w.]+)?[ \t]+import\b/m.test(content) && build.test(content)) return directory;
    }
    for (const entry of children) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && !ignoredScanDirectories.has(entry.name) &&
          !exists(join(directory, entry.name, '.git'))) directories.push(join(directory, entry.name));
    }
  }
}
