import { readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

// Environment variables a normal run of the project may set, so code reading them cannot assume them unset: keys
// assigned by package.json scripts (`KEY=v cmd`, `cross-env KEY=v`, `env KEY=v`, `export KEY=`, and the env files
// `dotenv -e`, `env-cmd -f` and `--env-file` name), `.env*` files, Dockerfile `ENV`, compose `environment:` and
// `env_file:`, Procfile commands, Makefile recipes and `export` lines, and `export` lines of shell scripts. Read in a
// source file's directory and each ancestor up to the project root (a package and its workspace root), each directory
// once per instance. Text-level: a key found anywhere there counts, whatever the value.
export class RunEnv {
  private readonly directories = new Map<string, ReadonlySet<string>>();
  private readonly chains = new Map<string, ReadonlySet<string>>();
  private readonly files = new Map<string, readonly string[]>();

  constructor(readonly root: string) {}

  // Whether a run of the code in `file` (absolute, or relative to the root) may have `name` set.
  sets(name: string, file: string) {
    return this.keys(file).has(name);
  }

  keys(file: string): ReadonlySet<string> {
    return this.chain(dirname(resolve(this.root, file)));
  }

  private chain(directory: string): ReadonlySet<string> {
    const path = relative(this.root, directory);
    if (path.startsWith('..') || isAbsolute(path)) directory = this.root;
    let keys = this.chains.get(directory);
    if (!keys) {
      const own = this.directory(directory);
      const parent = directory === this.root ? undefined : this.chain(dirname(directory));
      keys = parent?.size ? new Set([...own, ...parent]) : own;
      this.chains.set(directory, keys);
    }
    return keys;
  }

  private directory(directory: string): ReadonlySet<string> {
    let keys = this.directories.get(directory);
    if (keys) return keys;
    const found = new Set<string>();
    let entries: string[] = [];
    try {
      entries = readdirSync(directory, { withFileTypes: true }).filter(entry => !entry.isDirectory()).map(entry => entry.name);
    } catch {
      // An unreadable directory sets nothing.
    }
    for (const name of entries) {
      const path = join(directory, name);
      if (name === 'package.json') {
        let scripts: unknown;
        try {
          scripts = JSON.parse(readFileSync(path, 'utf8'))?.scripts;
        } catch {
          continue;
        }
        if (!scripts || typeof scripts !== 'object') continue;
        for (const command of Object.values(scripts)) if (typeof command === 'string') this.command(command, directory, found);
      } else if (/^\.env/.test(name)) for (const key of this.envFile(path)) found.add(key);
      else if (/^Dockerfile(?:[.-][\w.-]+)?$|\.dockerfile$/i.test(name)) {
        for (const line of logical(read(path))) {
          const env = /^\s*ENV\s+(.*)$/i.exec(line)?.[1];
          if (!env) continue;
          if (env.includes('=')) for (const [, key] of env.matchAll(/(?:^|\s)([A-Za-z_]\w*)=/g)) found.add(key);
          else if (/^[A-Za-z_]\w*/.test(env)) found.add(/^[A-Za-z_]\w*/.exec(env)![0]);
        }
      } else if (/^(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml$/i.test(name)) this.compose(read(path), directory, found);
      else if (/^Procfile(?:\.[\w.-]+)?$/i.test(name)) for (const line of logical(read(path))) this.command(line, directory, found);
      else if (/^(?:GNU)?makefile$|\.mk$/i.test(name)) {
        for (const line of logical(read(path))) {
          if (line.startsWith('\t')) this.command(line, directory, found);
          else for (const [, key] of line.matchAll(/^\s*export\s+([A-Za-z_]\w*)/g)) found.add(key);
        }
      } else if (/\.sh$/.test(name)) {
        for (const line of logical(read(path))) for (const [, key] of line.matchAll(/(?:^|[;&|(]\s*)export\s+([A-Za-z_]\w*)/g)) found.add(key);
      }
    }
    keys = found;
    this.directories.set(directory, keys);
    return keys;
  }

  // Keys a shell command line assigns, and those of the env files it loads.
  private command(command: string, directory: string, found: Set<string>) {
    for (const [, key] of command.matchAll(/(?:^|[\s;&|(`'"])(?:export\s+|set\s+)?([A-Za-z_]\w*)=/g)) found.add(key);
    if (!/\bdotenv|\benv-cmd\b|--env-file\b/.test(command)) return;
    for (const [, file] of command.matchAll(/(?:\s-e|\s-f|\s--file|\s--env-file)(?:=|\s+)['"]?([^\s'"&;|]+)/g)) {
      for (const key of this.envFile(join(directory, file))) found.add(key);
    }
  }

  private envFile(path: string): readonly string[] {
    let keys = this.files.get(path);
    if (!keys) {
      keys = read(path).split(/\r?\n/).flatMap(line => /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*[=:]/.exec(line)?.[1] ?? []);
      this.files.set(path, keys);
    }
    return keys;
  }

  // compose `environment:` (a list of `KEY=v` / `KEY`, or a map) and `env_file:` (one file or a list).
  private compose(text: string, directory: string, found: Set<string>) {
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
        const item = entry.trim().replace(/^['"]|['"]$/g, '');
        if (key === 'env_file') {
          const file = (/^path:\s*(.+)$/.exec(item)?.[1] ?? item).replace(/^['"]|['"]$/g, '');
          if (file && !file.includes(':')) for (const name of this.envFile(join(directory, file))) found.add(name);
        } else {
          const name = /^([A-Za-z_][\w.]*)/.exec(item)?.[1];
          if (name) found.add(name);
        }
      }
    }
  }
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
