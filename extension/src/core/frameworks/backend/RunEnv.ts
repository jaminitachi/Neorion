import { readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const dockerfile = /^(?:Dockerfile(?:[.-][\w.-]+)?|[\w.-]+\.dockerfile)$/i;
export const runEnvFile = (name: string) => name.startsWith('.env') || dockerfile.test(name);

export type Assignment = { value: string; source: string };
// null is an unknown value; false records presence in an alternate script only.
type Variables = Map<string, Assignment | null | false>;

export class RunEnv {
  private readonly cache = new Map<string, Variables>();
  // The files (and `package.json <script> script`s) that mention each variable, per directory.
  private readonly origins = new Map<string, Map<string, string[]>>();
  private readonly root: string;

  constructor(root: string) { this.root = resolve(root); }

  get(name: string, file: string) {
    const assignment = this.at(file).get(name);
    return assignment === false ? null : assignment;
  }

  /** Every variable name the run configuration for `file` mentions. */
  names(file: string) { return [...this.at(file).keys()]; }

  /** The run files that mention `name` for `file`. */
  sources(name: string, file: string) { return this.origins.get(this.directory(file))?.get(name) ?? []; }

  private at(file: string) { return this.variables(this.directory(file)); }

  private directory(file: string) {
    const directory = dirname(resolve(this.root, file));
    const path = relative(this.root, directory);
    return path === '..' || path.startsWith('..' + sep) || isAbsolute(path) ? this.root : directory;
  }

  private variables(directory: string): Variables {
    const cached = this.cache.get(directory);
    if (cached) return cached;
    const found: Variables = directory === this.root ? new Map() : new Map(this.variables(dirname(directory)));
    const origins = new Map(directory === this.root ? [] : this.origins.get(dirname(directory)));
    const mention = (name: string, source: string) => origins.set(name, [...origins.get(name) ?? [], source]);
    const add = (name: string, source: string, raw?: string) => {
      mention(name, source);
      const value = raw === undefined ? undefined : literal(raw);
      const previous = found.get(name);
      if (previous === null) return;
      found.set(name, value === undefined || (previous && previous.value !== value)
        ? null : { value, source: previous && previous.source.endsWith(' script') ? previous.source : source });
    };

    let entries: string[] = [];
    try { entries = readdirSync(directory); } catch { /* No local run files. */ }
    for (const name of entries) {
      if (!runEnvFile(name)) continue;
      const path = join(directory, name);
      const source = relative(this.root, path).split(sep).join('/');
      const content = read(path);
      if (name.startsWith('.env')) {
        for (const [, key, raw] of content.matchAll(/^[ \t]*(?:export\s+)?([A-Za-z_][\w.-]*)[ \t]*[=:][ \t]*(.*)$/gm)) add(key, source, raw);
      } else {
        for (const [, env] of content.replace(/\\\r?\n/g, ' ').matchAll(/^[ \t]*ENV[ \t]+(.+)$/gim)) {
          const legacy = /^([A-Za-z_]\w*)\s+(.*)$/.exec(env);
          if (legacy) add(legacy[1], source, legacy[2]);
          else for (const [, key, raw] of env.matchAll(pairs)) add(key, source, raw);
        }
      }
    }

    const manifest = join(directory, 'package.json');
    try {
      const scripts = JSON.parse(read(manifest))?.scripts ?? {};
      const primary = Object.prototype.hasOwnProperty.call(scripts, 'start') ? 'start' : 'dev';
      const source = relative(this.root, manifest).split(sep).join('/') + ' ' + primary + ' script';
      for (const [script, command] of Object.entries(scripts)) {
        if (typeof command !== 'string') continue;
        const line = command.replace(/^\s*(?:(?:cross-env(?:-shell)?|env|export|set)\s+)?/, '');
        let end = 0;
        if (script === primary) {
          for (const match of line.matchAll(pairs)) {
            if (match.index !== end) break;
            add(match[1], source, match[2]);
            end += match[0].length;
          }
        }
        for (const [, key] of line.slice(end).matchAll(/(?:^|[\s;&|('"])([A-Za-z_]\w*)=/g)) {
          if (script === primary) add(key, source);
          else {
            mention(key, `${relative(this.root, manifest).split(sep).join('/')} ${script} script`);
            if (!found.has(key)) found.set(key, false);
          }
        }
      }
    } catch { /* Missing or invalid package manifest. */ }
    this.cache.set(directory, found);
    this.origins.set(directory, origins);
    return found;
  }
}

const pairs = /(?:^|\s)([A-Za-z_]\w*)=('[^']*'|"[^"]*"|[^\s;&|<>()]*)(?=\s|[;&|]|$)/g;

function literal(raw: string) {
  const text = raw.trim();
  const quoted = /^(?:"([^"]*)"|'([^']*)')(?:\s+#.*)?$/.exec(text);
  if (quoted?.[2] !== undefined) return quoted[2];
  const value = quoted?.[1] ?? text.replace(/\s+#.*$/, '');
  if (!/[$\x60\\'"<>]/.test(value) && !value.startsWith('#')) return value;
}

function read(path: string) {
  try { return readFileSync(path, 'utf8'); } catch { return ''; }
}
