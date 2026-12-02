import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { valid } from 'semver';
import { parse } from 'yaml';
import type { BackendIndex } from '../BackendTypes';
import { classify } from '../VerifiedVersions';

export function nestVersion(root: string): BackendIndex['version'] {
  const read = (file: string) => {
    try { return readFileSync(join(root, file), 'utf8'); } catch { return ''; }
  };
  const json = (file: string) => {
    try { return JSON.parse(read(file)); } catch { return undefined; }
  };
  const installed = json('node_modules/@nestjs/core/package.json')?.version;
  const npm = json('npm-shrinkwrap.json') ?? json('package-lock.json');
  const manifest = json('package.json');
  const spec = manifest?.dependencies?.['@nestjs/core'] ?? manifest?.devDependencies?.['@nestjs/core'];
  let locked = npm?.packages?.['node_modules/@nestjs/core']?.version ?? npm?.dependencies?.['@nestjs/core']?.version;
  if (!locked) {
    try {
      const workspace = parse(read('pnpm-lock.yaml'));
      const importer = workspace?.importers?.['.'] ?? workspace;
      const entry = importer?.dependencies?.['@nestjs/core'] ?? importer?.devDependencies?.['@nestjs/core'];
      locked = (entry?.version ?? entry)?.split('(')[0];
    } catch { /* Invalid lockfile supplies no version evidence. */ }
  }
  if (!locked && spec) {
    const entries = read('yarn.lock').split(/\n(?=\S)/);
    const entry = entries.find(block => block.split('\n', 1)[0].split(/,\s*/).some(key =>
      key.replace(/^"|"?:$/g, '') === '@nestjs/core@' + spec));
    locked = /^\s+version\s+"?([^"\s]+)/m.exec(entry ?? '')?.[1];
  }
  if (typeof installed === 'string' && valid(installed)) return { value: installed, basis: 'installed', verified: classify('nestjs', installed).verified };
  if (typeof locked === 'string' && valid(locked)) return { value: locked, basis: 'lockfile', verified: classify('nestjs', locked).verified };
  return typeof spec === 'string' ? { value: spec, basis: 'manifest-range', verified: false } : { basis: 'unknown', verified: false };
}
