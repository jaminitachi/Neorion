import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, sep } from 'node:path';

// The environment a project starts with by default: the variables its default start command sets (package.json
// scripts.start, else scripts.dev / start:dev), and the env files the framework or the code loads from fixed paths.
// A variable another script or run target (Makefile, Procfile, other package.json scripts) sets is undecidable when the
// default command does not set it: the project is also started that way. Environment-name variables (NODE_ENV, APP_ENV,
// ...) set by a Dockerfile or compose file are undecidable too.
export type EnvValue = { kind: 'set'; value: string; source: string } | { kind: 'unset' } | { kind: 'unknown' };
// An env file at a project-relative path: its entries (null for a value that cannot be read statically), absent
// (missing or ignored by git, so not in a checkout), or unknown.
export type EnvFile = Map<string, string | null> | 'absent' | 'unknown';

type StartCommand = { values: Map<string, string | null>; files: string[]; opaque: boolean; text: string; script: string };

const environmentName = /^(?:NODE_ENV|ENV|ENVIRONMENT|STAGE|APP_ENV|APP_ENVIRONMENT|APP_STAGE|GIN_MODE|FLASK_ENV|DJANGO_ENV|PYTHON_ENV|GO_ENV|\w*_ENV)$/i;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function read(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

// Shell words of a command segment, with quotes removed. A word whose value needs the shell (expansions, command
// substitution) keeps a marker so its value reads as unknown.
function words(segment: string): string[] {
  const out: string[] = [];
  const pattern = /(?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/g;
  for (const match of segment.match(pattern) ?? []) {
    const dynamic = /\$|`/.test(match.replace(/'[^']*'/g, ''));
    const text = match.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'|\\(.)/g, (_, double, single, escaped) =>
      double !== undefined ? double.replace(/\\(.)/g, '$1') : single !== undefined ? single : escaped);
    out.push(dynamic ? `\u0000${text}` : text);
  }
  return out;
}

// Entries of a dotenv file: `KEY=value`, `export KEY=value`, quoted values; a value that expands others is unknown.
export function parseEnvFile(text: string): Map<string, string | null> {
  const entries = new Map<string, string | null>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*[=:]\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    const quote = value[0];
    if (quote === '"' || quote === "'" || quote === '`') {
      const end = value.indexOf(quote, 1);
      if (end < 0) {
        entries.set(match[1], null);
        continue;
      }
      const inner = value.slice(1, end);
      entries.set(match[1], quote !== "'" && /\$\{?\w/.test(inner) ? null : quote === '"' ? inner.replace(/\\n/g, '\n') : inner);
      continue;
    }
    value = value.replace(/\s+#.*$/, '').trim();
    entries.set(match[1], /\$\{?\w/.test(value) ? null : value);
  }
  return entries;
}

// A .gitignore pattern as a regular expression over project-relative paths.
function ignorePattern(line: string, base: string) {
  let pattern = line;
  const negate = pattern.startsWith('!');
  if (negate) pattern = pattern.slice(1);
  const directory = pattern.endsWith('/');
  pattern = pattern.replace(/\/+$/, '');
  const anchored = pattern.includes('/');
  pattern = pattern.replace(/^\//, '');
  let source = '';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      source += pattern[index + 2] === '/' ? '(?:.*/)?' : '.*';
      index += pattern[index + 2] === '/' ? 2 : 1;
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else if (char === '[') {
      const end = pattern.indexOf(']', index);
      if (end < 0) source += '\\[';
      else {
        source += pattern.slice(index, end + 1).replace(/^\[!/, '[^');
        index = end;
      }
    } else if (char === '\\' && index + 1 < pattern.length) source += escape(pattern[++index]);
    else source += escape(char);
  }
  const prefix = base ? escape(base) + '/' : '';
  // A directory pattern matches the directory and everything under it; a file pattern matches the path itself or a
  // directory containing it.
  const regex = new RegExp(`^${prefix}${anchored ? '' : '(?:.*/)?'}${source}${directory ? '/.+' : '(?:/.+)?'}$`);
  return { regex, negate };
}

export class StartEnvironment {
  private start?: StartCommand | null;
  private others?: string;
  private deployment?: string;
  private repository?: string;
  private readonly files = new Map<string, EnvFile>();

  constructor(private readonly root: string) {}

  // A variable as the default start command leaves it, then the env files given (in order, the first that sets it
  // wins: loaders do not override variables already set), then other run targets.
  lookup(name: string, envFiles: readonly (string | null)[] = [], options: { caseInsensitive?: boolean } = {}): EnvValue {
    const same = (key: string) => options.caseInsensitive ? key.toLowerCase() === name.toLowerCase() : key === name;
    const start = this.command();
    if (start) {
      const entry = [...start.values].find(([key]) => same(key));
      if (entry) return entry[1] === null ? { kind: 'unknown' } : { kind: 'set', value: entry[1], source: `scripts.${start.script}` };
      if (start.opaque || this.assigns(start.text, name, options.caseInsensitive)) return { kind: 'unknown' };
      for (const path of start.files) {
        const found = this.fileValue(path, same);
        if (found) return found;
      }
    }
    for (const path of envFiles) {
      if (path === null) return { kind: 'unknown' };
      const found = this.fileValue(path, same);
      if (found) return found;
    }
    if (this.assigns(this.otherTargets(), name, options.caseInsensitive)) return { kind: 'unknown' };
    if (environmentName.test(name) && this.assigns(this.deploymentFiles(), name, options.caseInsensitive)) return { kind: 'unknown' };
    return { kind: 'unset' };
  }

  // Whether the default start command loads env files or sets variables the code cannot see statically.
  private fileValue(path: string, same: (key: string) => boolean): EnvValue | undefined {
    const file = this.file(path);
    if (file === 'absent') return;
    if (file === 'unknown') return { kind: 'unknown' };
    const entry = [...file].find(([key]) => same(key));
    if (!entry) return;
    return entry[1] === null ? { kind: 'unknown' } : { kind: 'set', value: entry[1], source: normalize(path).split(sep).join('/') };
  }

  // An env file at a project-relative path. One git ignores is not part of the project: it is absent. A path outside
  // the project is read only inside its git repository; beyond it, the file depends on the machine (unknown).
  file(path: string): EnvFile {
    const key = normalize(path);
    let found = this.files.get(key);
    if (found) return found;
    const absolute = join(this.root, key);
    const rel = relative(this.root, absolute).split(sep).join('/');
    if (rel.startsWith('..') && relative(this.repositoryRoot(), absolute).split(sep).join('/').startsWith('..')) found = 'unknown';
    else {
      const text = read(absolute);
      found = text === undefined || this.ignored(rel) ? 'absent' : parseEnvFile(text);
    }
    this.files.set(key, found);
    return found;
  }

  // Whether git ignores a project-relative path: .gitignore files from the repository root (the nearest directory
  // holding .git, else the project root) down to its directory, and .git/info/exclude; the last matching pattern decides.
  ignored(path: string) {
    const full = relative(this.repositoryRoot(), join(this.root, path)).split(sep).join('/');
    const patterns: { regex: RegExp; negate: boolean }[] = [];
    const add = (text: string | undefined, base: string) => {
      for (const raw of text?.split(/\r?\n/) ?? []) {
        const line = raw.replace(/(?<!\\)\s+$/, '');
        if (line && !line.startsWith('#')) patterns.push(ignorePattern(line, base));
      }
    };
    add(read(join(this.repositoryRoot(), '.git', 'info', 'exclude')), '');
    const parts = full.split('/');
    for (let index = 0; index < parts.length; index++) {
      const base = parts.slice(0, index).join('/');
      add(read(join(this.repositoryRoot(), base, '.gitignore')), base);
    }
    let ignored = false;
    for (const { regex, negate } of patterns) if (regex.test(full)) ignored = !negate;
    return ignored;
  }

  // The nearest directory holding .git, else the project root.
  private repositoryRoot() {
    if (this.repository === undefined) {
      this.repository = this.root;
      for (let directory = this.root; ; directory = dirname(directory)) {
        if (statSync(join(directory, '.git'), { throwIfNoEntry: false })) {
          this.repository = directory;
          break;
        }
        if (dirname(directory) === directory) break;
      }
    }
    return this.repository;
  }

  private scripts(): Record<string, string> {
    try {
      const manifest = JSON.parse(read(join(this.root, 'package.json')) ?? '{}');
      const scripts = manifest?.scripts;
      return scripts && typeof scripts === 'object' ? Object.fromEntries(Object.entries(scripts).filter(([, value]) => typeof value === 'string')) as Record<string, string> : {};
    } catch {
      return {};
    }
  }

  // The default start command: package.json scripts.start, else scripts.dev or start:dev, with the scripts it runs
  // through npm/yarn/pnpm followed. Null when the project has none.
  private command(): StartCommand | null {
    if (this.start !== undefined) return this.start;
    const scripts = this.scripts();
    const name = ['start', 'dev', 'start:dev'].find(candidate => scripts[candidate] !== undefined);
    this.start = null;
    if (!name) return null;
    const result: StartCommand = { values: new Map(), files: [], opaque: false, text: '', script: name };
    this.run(scripts, name, result, new Set());
    this.start = result;
    return result;
  }

  // Runs a script's command: assignments made for the command that keeps running (the last one) are its environment;
  // an assignment made only for an earlier command, or a command that runs several, leaves the variable unknown.
  private run(scripts: Record<string, string>, name: string, result: StartCommand, seen: Set<string>) {
    if (seen.has(name) || seen.size > 6) {
      result.opaque = true;
      return;
    }
    seen.add(name);
    const command = scripts[name];
    result.text += '\n' + command;
    const segments = command.split(/&&|\|\||;|\|/);
    for (const [index, segment] of segments.entries()) {
      const last = index === segments.length - 1;
      const local = new Map<string, string | null>();
      const tokens = words(segment);
      let position = 0;
      let exported = false;
      while (position < tokens.length) {
        const token = tokens[position];
        const plain = token.replace(/^\u0000/, '');
        const assignment = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(plain);
        if (assignment) {
          local.set(assignment[1], token.startsWith('\u0000') ? null : assignment[2]);
          position++;
        } else if (['cross-env', 'cross-env-shell', 'env', 'npx', 'export'].includes(plain)) {
          if (plain === 'export') exported = true;
          position++;
        } else if (plain === 'dotenv' || plain === 'env-cmd') {
          // dotenv-cli: `dotenv [-e file]... [-v K=V] [--] cmd`; env-cmd: `env-cmd [-f file] cmd`. Without a file
          // they read .env; an rc file or cascading environments are not read here.
          let file = false;
          position++;
          while (position < tokens.length && tokens[position].startsWith('-')) {
            const flag = tokens[position];
            if (flag === '--') {
              position++;
              break;
            }
            if (['-e', '-f', '--file'].includes(flag) && tokens[position + 1]) {
              result.files.push(tokens[position + 1].replace(/^\u0000/, ''));
              if (tokens[position + 1].startsWith('\u0000')) result.opaque = true;
              file = true;
              position += 2;
            } else if (flag === '-v' && tokens[position + 1]) {
              const value = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(tokens[position + 1].replace(/^\u0000/, ''));
              if (value) local.set(value[1], tokens[position + 1].startsWith('\u0000') ? null : value[2]);
              else result.opaque = true;
              position += 2;
            } else {
              result.opaque = true;
              position++;
            }
          }
          if (!file) result.files.push('.env');
        } else {
          // The command itself: a package manager running another script is followed; node reads --env-file.
          const manager = /^(?:npm|yarn|pnpm|bun)$/.test(plain);
          const rest = tokens.slice(position + 1).map(word => word.replace(/^\u0000/, ''));
          let target: string | undefined;
          if (manager) {
            if (rest[0] === 'run' || rest[0] === 'run-script') target = rest[1];
            else if (rest[0] === 'start') target = 'start';
            else if (plain !== 'npm' && rest[0] && scripts[rest[0]] !== undefined) target = rest[0];
          }
          if (/^(?:concurrently|npm-run-all|run-p|run-s|nodemon|turbo|nx)$/.test(plain) && rest.some(word => /\b[A-Z_][A-Z0-9_]*=/.test(word))) {
            result.opaque = true;
          }
          for (let index = 0; index < rest.length; index++) {
            const flag = /^--env-file(?:-if-exists)?(?:=(.*))?$/.exec(rest[index]);
            if (flag) result.files.push(flag[1] ?? rest[++index] ?? '.env');
          }
          if (last) {
            for (const [key, value] of local) result.values.set(key, value);
            if (target && scripts[target] !== undefined) this.run(scripts, target, result, seen);
          } else {
            // An earlier command (a build step) runs with its own environment; what it sets is not decided here.
            const earlier: StartCommand = { values: new Map(local), files: [], opaque: false, text: '', script: name };
            if (target && scripts[target] !== undefined) this.run(scripts, target, earlier, seen);
            result.text += earlier.text;
            result.opaque ||= earlier.opaque;
            for (const key of earlier.values.keys()) if (!result.values.has(key)) result.values.set(key, null);
          }
          break;
        }
      }
      // `export A=b` sets the variable for the commands after it; a bare shell assignment is not passed on.
      if (position >= tokens.length) {
        for (const [key, value] of local) {
          if (exported) result.values.set(key, value);
          else if (!result.values.has(key)) result.values.set(key, null);
        }
      }
    }
  }

  // Scripts other than the default start command and the scripts it runs, and run targets of other tools.
  private otherTargets() {
    if (this.others === undefined) {
      const scripts = this.scripts();
      const start = this.command();
      const used = new Set<string>();
      if (start) {
        const queue = [start.script];
        while (queue.length) {
          const name = queue.pop()!;
          if (used.has(name)) continue;
          used.add(name);
          for (const match of (scripts[name] ?? '').matchAll(/\b(?:npm|yarn|pnpm|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)) queue.push(match[1]);
        }
      }
      const texts = Object.entries(scripts).filter(([name]) => !used.has(name)).map(([, command]) => command);
      for (const file of ['Makefile', 'makefile', 'GNUmakefile', 'Procfile', 'Procfile.dev', 'justfile', 'Taskfile.yml', 'Taskfile.yaml']) {
        const text = read(join(this.root, file));
        if (text) texts.push(text);
      }
      this.others = texts.join('\n');
    }
    return this.others;
  }

  // Container and compose files: they set environment names for deployments.
  private deploymentFiles() {
    if (this.deployment === undefined) {
      const texts: string[] = [];
      try {
        for (const entry of readdirSync(this.root)) {
          if (/^(?:Dockerfile|.*\.Dockerfile|(?:docker-)?compose[\w.-]*\.ya?ml)$/i.test(entry)) texts.push(read(join(this.root, entry)) ?? '');
        }
      } catch {
        // An unreadable root has no deployment files.
      }
      this.deployment = texts.join('\n').replace(/^\s*ENV\s+([A-Za-z_]\w*)\s+/gm, '$1=');
    }
    return this.deployment;
  }

  // Whether text assigns a variable: `NAME=value`, `export NAME=value`, `NAME: value` (compose), `NAME ?= value` (make).
  private assigns(text: string, name: string, caseInsensitive?: boolean) {
    return new RegExp(`(?<![\\w$\\{.-])${escape(name)}\\s*(?:[?:+]?=(?!=)|:\\s)`, caseInsensitive ? 'i' : '').test(text);
  }
}
