import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { valid } from 'semver';
import { parse } from 'yaml';
import type { BackendIndex } from '../BackendTypes';
import { classify, nestProfile } from '../VerifiedVersions';

type PackageVersion = { value?: string; basis: BackendIndex['version']['basis'] };

function packageVersion(root: string, name: string): PackageVersion {
  const read = (file: string) => {
    try { return readFileSync(join(root, file), 'utf8'); } catch { return ''; }
  };
  const json = (file: string) => {
    try { return JSON.parse(read(file)); } catch { return undefined; }
  };
  const installed = json(`node_modules/${name}/package.json`)?.version;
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

// The Express adapter is a separate package. Its major selects the Express and
// path-to-regexp versions, so it must agree with the core major.
export function nestPlatformMismatch(root: string, core: BackendIndex['version']): string | undefined {
  if (core.basis !== 'installed' && core.basis !== 'lockfile' || !core.value) return;
  const platform = packageVersion(root, '@nestjs/platform-express');
  if (platform.basis !== 'installed' && platform.basis !== 'lockfile' || !platform.value) return;
  const major = (value: string) => /^\D*(\d+)/.exec(value)?.[1];
  const [coreMajor, platformMajor] = [major(core.value), major(platform.value)];
  if (coreMajor && platformMajor && coreMajor !== platformMajor) return platform.value;
}
