import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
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

export function backendFramework(directory: string, pkg?: FrameworkManifest | null): BackendFramework | undefined {
  if (typeof (pkg?.dependencies?.['@nestjs/core'] ?? pkg?.devDependencies?.['@nestjs/core']) === 'string') return 'nestjs';
  for (const file of pythonManifests(directory)) {
    const content = readPythonManifest(directory, file) ?? '';
    if (content.split(/\r?\n/).some(line => !/^\s*#/.test(line) &&
        /(?:^|[\s"'=])fastapi(?=[\s"'[=<>~;!^]|$)/i.test(line))) return 'fastapi';
  }
}
