import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { valid } from 'semver';
import { parse } from 'yaml';
import type { BackendIndex } from '../BackendTypes';
import { classify, nestProfile } from '../VerifiedVersions';

type PackageVersion = { value?: string; basis: BackendIndex['version']['basis'] };

// Node resolves a package from the app's node_modules and then from each
// ancestor directory's node_modules.
export function packageCandidates(root: string, name: string) {
  const files: string[] = [];
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    files.push(join(dir, 'node_modules', name, 'package.json'));
    if (dirname(dir) === dir) return files;
  }
}

function installedVersion(root: string, name: string) {
  for (const file of packageCandidates(root, name)) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    try { return JSON.parse(text)?.version; } catch { return undefined; }
  }
}

export const nestPackages = ['@nestjs/core', '@nestjs/common', '@nestjs/platform-express'];

function packageVersion(root: string, name: string): PackageVersion {
  const read = (file: string) => {
    try { return readFileSync(join(root, file), 'utf8'); } catch { return ''; }
  };
  const json = (file: string) => {
    try { return JSON.parse(read(file)); } catch { return undefined; }
  };
  const installed = installedVersion(root, name);
  const npm = json('npm-shrinkwrap.json') ?? json('package-lock.json');
  const manifest = json('package.json');
  const spec = manifest?.dependencies?.[name] ?? manifest?.devDependencies?.[name];
  let locked = npm?.packages?.[`node_modules/${name}`]?.version ?? npm?.dependencies?.[name]?.version;
  if (!locked) {
    try {
      const workspace = parse(read('pnpm-lock.yaml'));
      const importer = workspace?.importers?.['.'] ?? workspace;
      const entry = importer?.dependencies?.[name] ?? importer?.devDependencies?.[name];
      locked = (entry?.version ?? entry)?.split('(')[0];
    } catch { /* Invalid lockfile supplies no version evidence. */ }
  }
  if (!locked && spec) {
    const entries = read('yarn.lock').split(/\n(?=\S)/);
    const entry = entries.find(block => block.split('\n', 1)[0].split(/,\s*/).some(key =>
      key.replace(/^"|"?:$/g, '') === name + '@' + spec));
    locked = /^\s+version\s+"?([^"\s]+)/m.exec(entry ?? '')?.[1];
  }
  if (typeof installed === 'string' && valid(installed)) return { value: installed, basis: 'installed' };
  if (typeof locked === 'string' && valid(locked)) return { value: locked, basis: 'lockfile' };
  return typeof spec === 'string' ? { value: spec, basis: 'manifest-range' } : { basis: 'unknown' };
}

export function nestVersion(root: string): BackendIndex['version'] {
  const core = packageVersion(root, '@nestjs/core');
  const exact = core.basis === 'installed' || core.basis === 'lockfile';
  const classified = classify('nestjs', exact ? core.value : undefined);
  return { ...core, verified: classified.verified, profile: exact ? classified.profile : nestProfile(undefined) };
}

// Nest publishes its packages with one version, and the probe measured each
// verified core version with the same @nestjs/common and
// @nestjs/platform-express. The Express adapter selects the Express and
// path-to-regexp versions, so any other pairing is unmeasured.
export function nestCompanionIssues(root: string, core: BackendIndex['version']): string[] {
  if (core.basis !== 'installed' && core.basis !== 'lockfile' || !core.value) return [];
  return nestPackages.slice(1).flatMap(name => {
    const found = packageVersion(root, name);
    if (found.basis !== 'installed' && found.basis !== 'lockfile' || !found.value) {
      return core.verified ? [`${name} version unknown`] : [];
    }
    return found.value === core.value ? [] : [`${name} ${found.value} does not match @nestjs/core ${core.value}`];
  });
}
