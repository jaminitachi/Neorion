import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';

// Source text that can bind an HTTP layer from a Nest package: global enhancer providers,
// middleware consumers and useGlobal* calls on the application.
const hooks = /\bAPP_(?:GUARD|INTERCEPTOR|PIPE|FILTER)\b|\bMiddlewareConsumer\b|\bconfigure\s*\(\s*consumer\b|\buseGlobal(?:Guards|Interceptors|Pipes|Filters)\b|\.forRoutes\s*\(/;
const requires = /(?:\brequire\s*\(|\bimport\s*\(|\bfrom\s*|\bimport\s+)\s*["']([^"'.\/][^"']*)["']/g;
// The framework itself: its modules are resolved by the adapter, and other packages that
// register enhancers reference APP_* from @nestjs/core in their own files.
const framework = new Set(['@nestjs/common', '@nestjs/core']);
const builtins = new Set(builtinModules);
const fileLimit = 4000;
const byteLimit = 32 * 1024 * 1024;
const cache = new Map<string, boolean>();

export function packageName(specifier: string) {
  if (/^(?:node:|\.|\/)/.test(specifier)) return;
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  return name && !builtins.has(name) && /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) ? name : undefined;
}

// Node module resolution: the nearest node_modules/<name> above the importing directory.
export function installedPackage(from: string, name: string) {
  for (let directory = resolve(from); ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules', name);
    if (statSync(join(candidate, 'package.json'), { throwIfNoEntry: false })?.isFile()) {
      try {
        return realpathSync(candidate);
      } catch {
        return;
      }
    }
    if (dirname(directory) === directory) return;
  }
}

type Manifest = { main?: unknown; exports?: unknown; dependencies?: Record<string, string>; peerDependencies?: Record<string, string> };

function manifest(directory: string): Manifest | undefined {
  try {
    return JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  } catch {
    return;
  }
}

// The directory holding the package entry: package.json main, or the "." export, else the root.
function entryDirectory(directory: string, pkg: Manifest) {
  let exported: unknown = pkg.exports;
  while (exported && typeof exported === 'object') {
    const record = exported as Record<string, unknown>;
    exported = record['.'] ?? record.require ?? record.node ?? record.import ?? record.default;
  }
  const entry = typeof pkg.main === 'string' ? pkg.main : typeof exported === 'string' ? exported : undefined;
  const target = entry ? resolve(directory, dirname(entry)) : directory;
  return target === directory || target.startsWith(directory + sep) ? target : directory;
}

function nestAware(pkg: Manifest) {
  return [pkg.dependencies, pkg.peerDependencies].some(deps => deps && Object.keys(deps).some(name => framework.has(name)));
}

/**
 * True only when an installed package (and the Nest-aware packages it loads) has no source
 * that can register guards, interceptors, pipes, filters or middleware for HTTP routes.
 */
export function inertPackage(from: string, name: string): boolean {
  const budget = { files: fileLimit, bytes: byteLimit };
  return scan(from, name, budget, new Set());
}

function scan(from: string, name: string, budget: { files: number; bytes: number }, active: Set<string>): boolean {
  const directory = installedPackage(from, name);
  if (!directory) return false;
  const pkg = manifest(directory);
  if (!pkg) return false;
  const stamp = statSync(join(directory, 'package.json'));
  const key = JSON.stringify([directory, stamp.size, stamp.mtimeMs]);
  const known = cache.get(key);
  if (known !== undefined) return known;
  if (active.has(directory)) return true;
  active.add(directory);
  const loaded = new Set<string>();
  let result = true;
  const visit = (current: string): boolean => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return false;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !visit(path)) return false;
      } else if (entry.isFile() && /\.[cm]?js$/.test(entry.name)) {
        const size = statSync(path).size;
        if (--budget.files < 0 || (budget.bytes -= size) < 0) return false;
        const text = readFileSync(path, 'utf8');
        if (hooks.test(text)) return false;
        for (const match of text.matchAll(requires)) {
          const dependency = packageName(match[1]);
          if (dependency && dependency !== name && !framework.has(dependency)) loaded.add(dependency);
        }
      }
    }
    return true;
  };
  try {
    result = visit(entryDirectory(directory, pkg));
    for (const dependency of [...loaded].sort()) {
      if (!result) break;
      const location = installedPackage(directory, dependency);
      const child = location && manifest(location);
      // Only Nest-aware packages can define modules or enhancers for the application.
      if (child && nestAware(child)) result = scan(directory, dependency, budget, active);
    }
  } finally {
    active.delete(directory);
  }
  cache.set(key, result);
  return result;
}
