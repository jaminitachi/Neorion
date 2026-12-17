import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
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

// The directories from `base` up to the nearest one with a .git marker, and that checkout's real path (none
// without a marker).
function checkout(base: string) {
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
  return { chain, repository: top && real(top) };
}

// The real path of a directory symlink under a FastAPI root that Python import resolution follows: one whose target
// stays inside the git checkout that encloses the root (a shared library vendored into a monorepo package). Undefined
// for a symlink that leaves the checkout, when the root has no .git ancestor, or for anything but a directory link.
export function pythonLinkTarget(root: string, path: string, repositories = new Map<string, string | undefined>()) {
  const base = resolve(root);
  if (!repositories.has(base)) repositories.set(base, checkout(base).repository);
  const repository = repositories.get(base), target = repository ? real(path) : undefined;
  try {
    return target && target.startsWith(repository + sep) && statSync(target).isDirectory() ? target : undefined;
  } catch {
    return;
  }
}

// Python manifests for a FastAPI root, relative to it. A monorepo often keeps the backend in a
// subdirectory and its uv/poetry lockfile at the repository root, so when the root has no
// lockfile the uv.lock/poetry.lock files of its ancestors are listed too (nearest first) — only
// inside a git checkout (a directory with a .git marker), never above it, and never through a
// symlink that leaves the checkout. Whether an ancestor lock applies is decided by the caller.
export function pythonManifestPaths(root: string) {
  const files = pythonManifests(root);
  if (files.some(file => lockfile.test(file))) return files;
  const base = resolve(root);
  const { chain, repository } = checkout(base);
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
  for (const file of pythonManifests(directory)) {
    const content = readPythonManifest(directory, file) ?? '';
    if (content.split(/\r?\n/).some(line => !/^\s*#/.test(line) &&
        /(?:^|[\s"'=])fastapi(?=[\s"'[=<>~;!^]|$)/i.test(line))) return 'fastapi';
  }
}
