import { readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// Environment variables a normal run of the project may set, so code reading them cannot assume them unset: keys
// assigned by package.json scripts (`KEY=v cmd`, `cross-env KEY=v`, `env KEY=v`, `export KEY=`, and the env files
// `dotenv -e`, `env-cmd -f` and `--env-file` name), `.env*` files, Dockerfile `ENV`, compose `environment:` and
// `env_file:`, Procfile commands, Makefile recipes and `export` lines, and `export` lines of shell scripts. Read in a
// source file's directory and each ancestor up to the project root (a package and its workspace root), each directory
// once per instance. Text-level: a key found anywhere there counts, whatever the value.
export type RunAssignment = { value: string; source: string };
type Assignments = Map<string, (RunAssignment | undefined)[]>;

export class RunEnv {
  private readonly chains = new Map<string, Assignments[]>();
  private readonly files = new Map<string, ReadonlyMap<string, string | undefined>>();

  private readonly root: string;

  constructor(root: string) { this.root = resolve(root); }

  // Whether a run of the code in `file` (absolute, or relative to the root) may have `name` set.
  sets(name: string, file: string) {
    return this.chain(dirname(resolve(this.root, file))).some(assignments => assignments.has(name));
  }

  literal(name: string, file: string): RunAssignment | undefined {
    const assignments = this.chain(dirname(resolve(this.root, file))).flatMap(entries => entries.get(name) ?? []);
    const first = assignments.find(entry => entry?.source.endsWith(' script')) ?? assignments[0];
    return first && assignments.every(entry => entry?.value === first.value) ? first : undefined;
  }

  private chain(directory: string): Assignments[] {
    const path = relative(this.root, directory);
    if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) directory = this.root;
    let keys = this.chains.get(directory);
    if (!keys) {
      const own = this.directory(directory);
      const parent = directory === this.root ? undefined : this.chain(dirname(directory));
      keys = [own, ...(parent ?? [])];
      this.chains.set(directory, keys);
    }
    return keys;
  }

  private directory(directory: string): Assignments {
    const found: Assignments = new Map();
    let entries: string[] = [];
    try {
      entries = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile() || entry.isSymbolicLink()).map(entry => entry.name);
    } catch {
      // An unreadable directory sets nothing.
    }
    for (const name of entries) {
      const path = join(directory, name);
      const source = relative(this.root, path).split(sep).join('/');
      const add = (key: string, raw?: string, label = source) => {
        const value = raw === undefined ? undefined : literalValue(raw);
        const entry = value === undefined ? undefined : { value, source: label };
        const previous = found.get(key) ?? [];
        previous.push(entry);
        found.set(key, previous);
      };
      if (name === 'package.json') {
        let scripts: unknown;
        try {
          scripts = JSON.parse(readFileSync(path, 'utf8'))?.scripts;
        } catch {
          continue;
        }
        if (!scripts || typeof scripts !== 'object') continue;
        const commands = scripts as Record<string, unknown>;
        const primary = Object.prototype.hasOwnProperty.call(commands, 'start') ? 'start' : 'dev';
        for (const [script, command] of Object.entries(commands)) {
          if (typeof command !== 'string') continue;
          this.command(command, directory, (key, raw, file) => {
            if (script === primary) {
              const config = file ? `${relative(this.root, file)} via ` : '';
              add(key, raw, `${config}${source} ${script} script`);
            } else if (!found.has(key)) {
              // Alternate scripts establish presence without competing with the default run.
              found.set(key, []);
            }
          });
        }
      } else if (/^\.env/.test(name)) for (const [key, raw] of this.envFile(path)) add(key, raw);
      else if (/^Dockerfile(?:[.-][\w.-]+)?$|\.dockerfile$/i.test(name)) {
        for (const line of logical(read(path))) {
          const env = /^\s*ENV\s+(.*)$/i.exec(line)?.[1];
          if (!env) continue;
          const legacy = /^([A-Za-z_]\w*)(?:\s+(.*))?$/.exec(env.trim());
          if (legacy) add(legacy[1], legacy[2]);
          else {
            const parsed = new Set<string>();
            for (const [, key, raw] of assignments(env)) {
              add(key, raw);
              parsed.add(key);
            }
            for (const [, key] of env.matchAll(/(?:^|\s)([A-Za-z_]\w*)=/g)) if (!parsed.has(key)) add(key);
          }
        }
      } else if (/^(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml$/i.test(name)) {
        this.compose(read(path), directory, (key, raw, file) => add(key, raw, file ? relative(this.root, file) : source));
      } else if (/^Procfile(?:\.[\w.-]+)?$/i.test(name)) {
        for (const line of logical(read(path))) this.command(line.replace(/^\s*[\w-]+:\s*/, ''), directory, (key, raw) => add(key, raw));
      } else if (/^(?:GNU)?makefile$|\.mk$/i.test(name)) {
        for (const line of logical(read(path))) {
          if (line.startsWith('\t')) this.command(line, directory, (key, raw) => add(key, raw));
          else {
            const assignment = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*[:?+]?=\s*(.*)$/.exec(line);
            const exported = /^\s*export\s+([A-Za-z_]\w*)/.exec(line);
            if (assignment) add(assignment[1], assignment[2]);
            else if (exported) add(exported[1]);
          }
        }
      } else if (/\.sh$/.test(name)) {
        for (const line of logical(read(path))) for (const [, key] of line.matchAll(/(?:^|[;&|(]\s*)export\s+([A-Za-z_]\w*)/g)) add(key);
      }
    }
    return found;
  }

  // Only leading shell assignments furnish literals. Other matches still prevent an unset assumption.
  private command(command: string, directory: string, add: (key: string, raw?: string, file?: string) => void) {
    const prefix = command.replace(/^\s*(?:(?:cross-env(?:-shell)?|env|export|set)\s+)?/, '');
    let end = 0;
    for (const match of assignments(prefix)) {
      if (prefix.slice(end, match.index).trim()) break;
      const [, key, raw] = match;
      add(key, raw);
      end = match.index + match[0].length;
    }
    const trailing = prefix.slice(end);
    for (const [, key] of trailing.matchAll(/(?:^|[\s;&|(`'"])(?:export\s+|set\s+)?([A-Za-z_]\w*)=/g)) add(key);
    if (!/\bdotenv|\benv-cmd\b|--env-file\b/.test(command)) return;
    for (const [, file] of command.matchAll(/(?:\s-e|\s-f|\s--file|\s--env-file)(?:=|\s+)['"]?([^\s'"&;|]+)/g)) {
      const path = resolve(directory, file);
      for (const [key, raw] of this.envFile(path)) add(key, raw, path);
    }
  }

  private envFile(path: string) {
    let entries = this.files.get(path);
    if (!entries) {
      const parsed = new Map<string, string | undefined>();
      for (const [, key, raw] of read(path).matchAll(/^\s*(?:export\s+)?([A-Za-z_][\w.-]*)[ \t]*[=:][ \t]*(.*)$/gm)) {
        parsed.set(key, parsed.has(key) && parsed.get(key) !== raw ? undefined : raw);
      }
      this.files.set(path, entries = parsed);
    }
    return entries;
  }

  // compose `environment:` (a list of `KEY=v` / `KEY`, or a map) and `env_file:` (one file or a list).
  private compose(text: string, directory: string, add: (key: string, raw?: string, file?: string) => void) {
    const lines = text.split(/\r?\n/);
    for (let at = 0; at < lines.length; at++) {
      const match = /^(\s*)(environment|env_file):\s*(.*?)\s*(?:#.*)?$/.exec(lines[at]);
      if (!match) continue;
      const [, indent, key, inline] = match;
      const values: string[] = [];
      if (inline) values.push(...inline.replace(/^[[{]|[\]}]$/g, '').split(','));
      for (; at + 1 < lines.length; at++) {
        const next = lines[at + 1];
        if (!next.trim() || /^\s*#/.test(next)) continue;
        if (/^\s*/.exec(next)![0].length <= indent.length) break;
        values.push(next.trim().replace(/^-\s*/, ''));
      }
      for (const entry of values) {
        const item = entry.trim().replace(/^(?:'([^']*)'|"([^"]*)")(?:\s+#.*)?$/, '$1$2');
        if (key === 'env_file') {
          const file = (/^path:\s*(.+)$/.exec(item)?.[1] ?? item).replace(/^['"]|['"]$/g, '');
          if (file && !file.includes(':')) {
            const path = resolve(directory, file);
            for (const [name, raw] of this.envFile(path)) add(name, raw, path);
          }
        } else {
          const assignment = /^['"]?([A-Za-z_][\w.-]*)['"]?(?:\s*([=:])\s*(.*))?/.exec(item);
          if (assignment) {
            const [, name, delimiter, raw] = assignment;
            add(name, delimiter === ':' && (!raw || /^(?:null|~)(?:\s+#.*)?$/i.test(raw)) ? undefined : raw);
          }
        }
      }
    }
  }
}

function assignments(text: string) {
  return text.matchAll(/(?:^|\s)([A-Za-z_]\w*)=('[^']*'|"[^"]*"|[^\s;&|<>()]*)(?=\s|[;&|]|$)/g);
}

function literalValue(raw: string) {
  const text = raw.trim();
  const quoted = /^(?:"([^"]*)"|'([^']*)')(?:\s+#.*)?$/.exec(text);
  if (quoted?.[2] !== undefined) return quoted[2];
  const value = quoted?.[1] ?? text.replace(/\s+#.*$/, '');
  if (!/[$`\\'"<>]/.test(value) && !value.startsWith('#')) return value;
}

function read(path: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

// Lines with backslash continuations joined.
function logical(text: string) {
  return text.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
}
