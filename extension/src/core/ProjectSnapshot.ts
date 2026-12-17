import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { pythonLinkTarget, pythonManifestPaths } from './frameworks/BackendProbe';
import { launchFile } from './frameworks/backend/LaunchFiles';
import { runEnvFile } from './frameworks/backend/RunEnv';
import { nestPackages, packageCandidates } from './frameworks/backend/nest/NestVersion';
import { workspaceDirectories } from './FindProject';

const ignored = new Set(['node_modules', '.git', '.next', '.neorion']);
const inputs = /\.(?:[cm]?[jt]sx?|json|mdx?|png|jpe?g|gif|txt|xml)$/i;

// Include candidate inputs even when TypeScript excludes them. This detects
// additions before the next graph build has resolved the tsconfig and imports.
export function projectSnapshot(root: string, backend?: import('./frameworks/BackendProbe').BackendFramework) {
    const hash = createHash('sha256');
    // FastAPI: directory symlinks Python resolution follows (see pythonFiles), with their target identity.
    const open = new Set<string>(), links = new Map<string, string | undefined>();
    function visit(relative: string) {
        let entries;
        try {
            entries = readdirSync(join(root, relative), { withFileTypes: true });
        } catch (error) {
            if (!['EACCES', 'EPERM', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
            return;
        }
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (ignored.has(entry.name) || backend && ['.venv', 'venv', '__pycache__', 'site-packages'].includes(entry.name)) continue;
            const file = relative + entry.name;
            const target = backend === 'fastapi' && entry.isSymbolicLink() ? pythonLinkTarget(root, join(root, file), links) : undefined;
            if (entry.isDirectory()) {
                visit(file + '/');
            } else if (target && !open.has(target)) {
                hash.update(JSON.stringify([file, 'link', target]));
                open.add(target);
                visit(file + '/');
                open.delete(target);
            } else if (inputs.test(file) || entry.name === 'pnpm-workspace.yaml' ||
                backend === 'gin' && /(?:\.go|\bgo\.(?:mod|sum))$/.test(file) ||
                backend === 'fastapi' && (launchFile(entry.name) || /(?:\.pyi?|\.toml|\.cfg|\.ya?ml|\.lock|Pipfile)$/.test(file)) ||
                (backend === 'nestjs' || backend === 'gin' || backend === 'fastapi') && runEnvFile(entry.name)) {
                const info = statSync(join(root, file), { throwIfNoEntry: false });
                if (info?.isFile()) hash.update(JSON.stringify([file, info.size, info.mtimeMs, info.ctimeMs]));
            }
        }
    }
    visit('');
    return hash.digest('hex');
}

// packageInputs: installed package files a Nest inert-module verdict was read from, so a
// JavaScript-only edit inside node_modules refreshes the index.
export function backendDependencySnapshot(root: string, framework?: import('./frameworks/BackendProbe').BackendFramework,
    packageInputs?: readonly string[]) {
    const hash = createHash('sha256');
    for (const file of Array.isArray(packageInputs) ? packageInputs : []) {
        if (typeof file !== 'string') continue;
        let info;
        let target = '';
        try {
            info = lstatSync(resolve(root, file), { throwIfNoEntry: false });
            // The resolved location too, so a retargeted package link is noticed.
            if (info) target = realpathSync(resolve(root, file));
        } catch {
            target = 'unresolved';
        }
        hash.update(JSON.stringify([file, info ? [info.isSymbolicLink(), info.size, info.mtimeMs, info.ctimeMs, target] : null]));
    }
    // Nest packages resolve through ancestor node_modules too.
    const nest = nestPackages.flatMap(name => packageCandidates(root, name));
    for (const file of framework === 'fastapi' ? pythonManifestPaths(root) : framework === 'gin' ? ['go.mod', 'go.sum'] : ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', ...nest]) {
        try {
            hash.update(file).update(readFileSync(resolve(root, file)));
        } catch (error) {
            if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
    }
    return hash.digest('hex');
}

// Installing dependencies can change router import resolution without changing tracked sources.
export function routerDependencySnapshot(root: string) {
    const directory = statSync(join(root, 'node_modules'), { throwIfNoEntry: false });
    return directory?.isDirectory() ? JSON.stringify([directory.ino, directory.mtimeMs, directory.ctimeMs]) : '';
}

export function workspaceInputsHash(root: string, offset: string, files: string[]) {
  if (offset !== '' && !/^\.\.(?:\/\.\.){0,7}$/.test(offset) || files.length > 256) return;
  const base = resolve(root, offset);
  const hash = createHash('sha256');
  for (const file of files) {
    if (!file || isAbsolute(file) || /[\\\x00-\x1f]/.test(file) || file.split('/').includes('..')) return;
    const absolute = join(base, file);
    const stat = statSync(absolute, { throwIfNoEntry: false });
    if (!stat) {
      // A pnpm workspace can acquire a root package.json after its first build.
      hash.update(JSON.stringify([file, null]));
      continue;
    }
    if (!stat.isFile() || !realpathSync(absolute).startsWith(base + sep)) return;
    hash.update(JSON.stringify([file, stat.size, stat.mtimeMs, stat.ctimeMs]));
  }
  return hash.digest('hex');
}

export type WorkspaceSources = { offset: string; packages: string[]; hash: string };

export function workspaceSourcesHash(root: string, { offset, packages }: Pick<WorkspaceSources, 'offset' | 'packages'>) {
  if (!/^\.\.(?:\/\.\.){0,7}$/.test(offset)) return;
  const workspace = resolve(root, offset);
  const hash = createHash('sha256');
  const catalog = workspaceDirectories(workspace);
  if (!catalog) return;
  hash.update(JSON.stringify(catalog.directories.map(directory => relative(workspace, directory))));
  for (const file of ['package.json', 'pnpm-workspace.yaml', 'tsconfig.json', 'jsconfig.json']) {
    const stat = statSync(join(workspace, file), { throwIfNoEntry: false });
    hash.update(JSON.stringify([file, stat?.mtimeMs, stat?.ctimeMs]));
  }
  for (const directory of packages) {
    if (!directory || isAbsolute(directory) || /[\\:\x00-\x1f]/.test(directory) ||
        directory.split('/').some(part => !part || part === '.' || part === '..')) return;
    const absolute = join(workspace, directory);
    const stat = statSync(absolute, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || resolve(realpathSync(absolute)) !== absolute) return;
    hash.update(JSON.stringify([directory, projectSnapshot(absolute)]));
  }
  return hash.digest('hex');
}
