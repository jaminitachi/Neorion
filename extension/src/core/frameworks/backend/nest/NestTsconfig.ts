import { readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { ts, type ImportDeclaration, type Project } from 'ts-morph';
import { packageName } from './NestPackages';
import type { Site } from '../BackendTypes';

// Module resolution for a TypeScript backend follows the tsconfig that compiles its entry file, which in a
// workspace is often not the one at the analysed root: apps/<app>/tsconfig.app.json extends
// apps/<app>/tsconfig.json, which extends ../../tsconfig.base.json holding `paths`. The compiler itself
// reads each candidate (JSONC, `extends` as a relative path, an array (TS 5+) or a package specifier,
// children overriding parents per compilerOptions key, `paths` replaced rather than merged, `baseUrl`
// relative to the config declaring it and `paths` targets relative to that baseUrl or, without one, to
// the declaring config's directory), so only the choice of config is decided here.

export type EntryConfig = { issues: (Site & { reason: string })[]; inputs: string[] };

const entryCall = /\bNestFactory\s*\.\s*create(?:Microservice|ApplicationContext)?\s*[<(]/;
// Nearest configs that may compile an entry file, most specific first.
const nearestNames = ['tsconfig.app.json', 'tsconfig.build.json', 'tsconfig.json'];
// Diagnostics about an empty file selection, which says nothing about compiler options.
const selectionCodes = new Set([18002, 18003]);

const declaredCache = new Map<string, boolean>();
const isFile = (file: string) => statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
const inside = (parent: string, file: string) => file === parent || file.startsWith(parent.endsWith(sep) ? parent : parent + sep);
const normal = (file: string) => resolve(file);

function readJsonc(file: string): any {
  try {
    const { config, error } = ts.parseConfigFileTextToJson(file, readFileSync(file, 'utf8'));
    return error || !config || typeof config !== 'object' ? undefined : config;
  } catch {
    return undefined;
  }
}

// Configs a build tool declares for the project holding `entry`: nest-cli.json (`compilerOptions.tsConfigPath`,
// per project or for the whole workspace) and the nearest Nx-style project.json (`targets.build.options.tsConfig`).
function declaredConfigs(root: string, entry: string): string[] {
  const found: string[] = [];
  const add = (value: unknown, ...bases: string[]) => {
    if (typeof value !== 'string' || !value) return;
    const file = bases.map(base => resolve(base, value)).find(isFile);
    if (file) found.push(file);
  };
  const cli = readJsonc(join(root, 'nest-cli.json'));
  if (cli) {
    const owns = (project: any) => [project?.root, project?.sourceRoot].some(dir => typeof dir === 'string' && dir &&
      inside(resolve(root, dir), entry));
    const projects = cli.projects && typeof cli.projects === 'object' ? Object.values(cli.projects) : [];
    const owner = projects.filter(owns);
    for (const project of owner as any[]) add(project?.compilerOptions?.tsConfigPath, root);
    if (!owner.length && (owns(cli) || cli.root === undefined && cli.sourceRoot === undefined)) add(cli.compilerOptions?.tsConfigPath, root);
  }
  for (let directory = dirname(entry); inside(root, directory); directory = dirname(directory)) {
    const manifest = join(directory, 'project.json');
    if (isFile(manifest)) {
      add(readJsonc(manifest)?.targets?.build?.options?.tsConfig, root, directory);
      break;
    }
    if (directory === root) break;
  }
  return found;
}

function nearestConfigs(root: string, entry: string): string[] {
  for (let directory = dirname(entry); inside(root, directory); directory = dirname(directory)) {
    const files = nearestNames.map(name => join(directory, name)).filter(isFile);
    if (files.length) return files;
    if (directory === root) break;
  }
  return [];
}

type Parsed = { root: string; file: string; options: ts.CompilerOptions; owns: boolean; errors: readonly ts.Diagnostic[]; extended: readonly string[] };

function parse(root: string, file: string, entry: string, cache: Map<string, Parsed>): Parsed {
  const key = file + '\0' + entry;
  const cached = cache.get(key);
  if (cached) return cached;
  const source = ts.readJsonConfigFile(file, ts.sys.readFile);
  const parsed = ts.parseJsonSourceFileConfigFileContent(source, ts.sys, dirname(file), undefined, file);
  const errors = [...(source as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [], ...parsed.errors].filter(error => !selectionCodes.has(error.code));
  const result = {
    root, file, options: parsed.options, errors, extended: (source as { extendedSourceFiles?: string[] }).extendedSourceFiles ?? [],
    owns: parsed.fileNames.some(name => normal(name) === entry)
  };
  cache.set(key, result);
  return result;
}

// What module resolution reads from a config's options, with every location absolute.
function aliasKey(options: ts.CompilerOptions) {
  const base = options.baseUrl ?? (options as { pathsBasePath?: string }).pathsBasePath;
  const paths = options.paths && base ? Object.entries(options.paths).map(([pattern, targets]) =>
    [pattern, targets.map(target => resolve(base, target))]) : [];
  return JSON.stringify([options.baseUrl ? resolve(options.baseUrl) : null, paths]);
}

// The config in an owner's chain whose `extends` names the file a not-found diagnostic reports, and that line.
function extendsSite(config: Parsed, error: ts.Diagnostic): Site {
  const root = config.root;
  const named = /'([^']*)'/.exec(ts.flattenDiagnosticMessageText(error.messageText, '\n'))?.[1];
  for (const file of [config.file, ...config.extended]) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const value = readJsonc(file)?.extends;
    const values: unknown[] = Array.isArray(value) ? value : [value];
    if (named === undefined || !values.some(entry => typeof entry === 'string' && (entry === named || resolve(dirname(file), entry) === named))) continue;
    const at = text.search(/"extends"\s*:/);
    return { file: relative(root, file).split(sep).join('/'), line: at < 0 ? 1 : text.slice(0, at).split('\n').length };
  }
  return { file: relative(root, config.file).split(sep).join('/'), line: 1 };
}

// Applies the `baseUrl`/`paths` of the config that compiles the application entry file to the project's module
// resolution. Configs that disagree, or a config whose `extends` chain cannot be read, are reported instead.
export function applyEntryConfig(root: string, project: Project, rootConfig: string | undefined): EntryConfig {
  root = normal(root);
  // Manifests may change between analyses of a long-running server.
  declaredCache.clear();
  const result: EntryConfig = { issues: [], inputs: [] };
  const display = (file: string) => relative(root, file).split(sep).join('/');
  const entries = project.getSourceFiles().map(file => normal(file.getFilePath())).filter(file => inside(root, file) &&
    !/[\\/]node_modules[\\/]|\.d\.[cm]?ts$|\.(?:spec|test)\.[cm]?tsx?$/.test(file.slice(root.length)) &&
    entryCall.test(project.getSourceFileOrThrow(file).getFullText()));
  if (!entries.length) return result;
  const cache = new Map<string, Parsed>();
  const owners: Parsed[] = [];
  for (const entry of entries) {
    const candidates = [...new Set([...declaredConfigs(root, entry), ...nearestConfigs(root, entry)])];
    owners.push(...candidates.map(file => parse(root, file, entry, cache)).filter(config => config.owns));
  }
  const configs = [...new Map(owners.map(config => [config.file, config])).values()];
  if (!configs.length) return result;
  for (const config of configs) {
    for (const file of [config.file, ...config.extended]) {
      if (!inside(root, file) || /[\\/]node_modules[\\/]/.test(file.slice(root.length))) result.inputs.push(normal(file));
    }
    for (const error of config.errors) {
      const missing = error.code === 6053 || error.code === 5083;
      result.issues.push({ ...missing ? extendsSite(config, error) : { file: display(config.file), line: 1 },
        reason: missing ? 'tsconfig extends unresolved' : 'tsconfig unreadable' });
    }
  }
  const keys = new Set(configs.map(config => aliasKey(config.options)));
  if (keys.size > 1) {
    for (const config of configs) result.issues.push({ file: display(config.file), line: 1, reason: 'tsconfig paths differ between configs for the entry file' });
    return result;
  }
  const chosen = configs[0];
  if (rootConfig && configs.length === 1 && normal(rootConfig) === chosen.file) return result;
  const current = project.getCompilerOptions();
  if (aliasKey(current) === [...keys][0]) return result;
  const { baseUrl, paths } = chosen.options;
  const pathsBasePath = (chosen.options as { pathsBasePath?: string }).pathsBasePath;
  project.compilerOptions.set({ baseUrl, paths, pathsBasePath } as ts.CompilerOptions);
  project.resolveSourceFileDependencies();
  return result;
}


// Whether a package is declared by a package.json, or installed in node_modules, at or above `directory`.
function declaredPackage(directory: string, name: string): boolean {
  const key = directory + '\0' + name;
  const cached = declaredCache.get(key);
  if (cached !== undefined) return cached;
  const manifest = readJsonc(join(directory, 'package.json'));
  const found = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].some(field =>
    manifest?.[field] && typeof manifest[field] === 'object' && Object.prototype.hasOwnProperty.call(manifest[field], name)) ||
    manifest?.name === name || isFile(join(directory, 'node_modules', name, 'package.json'));
  const parent = dirname(directory);
  const result = found || parent !== directory && declaredPackage(parent, name);
  declaredCache.set(key, result);
  return result;
}

// True when a non-relative import does not resolve under the project's compiler options and either matches a
// `paths` pattern or names no declared or installed package.
export function unresolvedImport(node: ImportDeclaration): boolean {
  const specifier = node.getModuleSpecifierValue();
  if (/^[./]/.test(specifier)) return false;
  const file = node.getSourceFile();
  const options = file.getProject().getCompilerOptions();
  if (node.getModuleSpecifierSourceFile()) return false;
  if (ts.resolveModuleName(specifier, file.getFilePath(), options, ts.sys).resolvedModule) return false;
  const aliased = Object.keys(options.paths ?? {}).some(pattern => {
    const star = pattern.indexOf('*');
    return star < 0 ? pattern === specifier
      : specifier.length >= pattern.length - 1 && specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1));
  });
  const name = packageName(specifier);
  return aliased || !name || !declaredPackage(dirname(file.getFilePath()), name);
}
