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
