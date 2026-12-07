import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { launchFile } from '../LaunchFiles';

// An ASGI server started from a project file: `uvicorn pkg.app:app`, `gunicorn -k uvicorn.workers.UvicornWorker
// pkg.app:app`, `hypercorn pkg.app:app`, `fastapi run path/main.py`. `unresolved` is set when the command is recognised
// but its served object cannot be read from the command alone (an environment variable, `--app-dir`, several targets).
export type Launch = {
  file: string; line: number; server: 'uvicorn' | 'gunicorn' | 'hypercorn' | 'fastapi';
  // `module:attr`; `call` when the server calls attr to build the app (uvicorn --factory, gunicorn/hypercorn `attr()`).
  target?: { module: string; attr: string; call: boolean };
  // fastapi run|dev: the path argument and --app, or neither (fastapi-cli discovery, see FastApiAdapter).
  path?: string; app?: string;
  // gunicorn without a visible uvicorn worker class (it may come from a config file).
  worker?: false;
  unresolved?: string;
  // The command may run in a directory other than the launch file's or the project root (a `cd`, a Dockerfile COPY of
  // a subdirectory or a WORKDIR away from the copied context, compose `working_dir:`/`build:`), which is not followed.
  chdir?: true;
  // Target extracted for entry-first ordering when the command itself stays unresolved (e.g. --app-dir, compose list).
  seed?: { module?: string; path?: string; base?: string };
  text: string;
};
export type ScriptTarget = { file: string; module: string };

const ignored = new Set(['node_modules', 'vendor', 'venv', '__pycache__', 'site-packages', 'build', 'dist']);
const maxFiles = 256;
const maxBytes = 256 * 1024;
const maxDepth = 6;
const appToken = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*):([A-Za-z_]\w*)(\(\))?$/;
const separators = new Set(['&&', '||', ';', '|', '&']);
// Options that take a separate value, per server (uvicorn 0.x `uvicorn --help`, gunicorn settings, hypercorn
// config, fastapi-cli 0.0.34 run/dev). An unknown option is read as a flag; the app token check below keeps an
// unknown option's value from being mistaken for the app unless it has the `module:attr` shape.
const valueOptions: Record<Launch['server'], Set<string>> = {
  uvicorn: new Set(['--host', '--port', '--uds', '--fd', '--reload-dir', '--reload-include', '--reload-exclude', '--reload-delay',
    '--workers', '--loop', '--http', '--ws', '--ws-max-size', '--ws-max-queue', '--ws-ping-interval', '--ws-ping-timeout',
    '--ws-per-message-deflate', '--lifespan', '--interface', '--env-file', '--log-config', '--log-level', '--root-path',
    '--limit-concurrency', '--limit-max-requests', '--backlog', '--timeout-keep-alive', '--timeout-graceful-shutdown',
    '--ssl-keyfile', '--ssl-certfile', '--ssl-keyfile-password', '--ssl-version', '--ssl-cert-reqs', '--ssl-ca-certs',
    '--ssl-ciphers', '--header', '--forwarded-allow-ips', '--app-dir', '--h11-max-incomplete-event-size']),
  gunicorn: new Set(['-b', '--bind', '-w', '--workers', '-k', '--worker-class', '-c', '--config', '-t', '--timeout',
    '--graceful-timeout', '--keep-alive', '--threads', '--max-requests', '--max-requests-jitter', '--log-level',
    '--access-logfile', '--error-logfile', '--log-file', '--access-logformat', '--chdir', '--pid', '-p', '-u', '--user',
    '-g', '--group', '-n', '--name', '-e', '--env', '--forwarded-allow-ips', '--worker-connections', '--backlog',
    '--pythonpath', '--certfile', '--keyfile', '--ca-certs', '--log-config', '--statsd-host', '--statsd-prefix',
    '--worker-tmp-dir', '--umask', '--limit-request-line', '--limit-request-fields', '--limit-request-field_size',
    '--log-syslog-to', '--logger-class', '--paste', '--proxy-allow-from']),
  hypercorn: new Set(['-b', '--bind', '-w', '--workers', '-k', '--worker-class', '-c', '--config', '--root-path',
    '--log-level', '--access-logfile', '--error-logfile', '--log-file', '--access-logformat', '--keyfile', '--certfile',
    '--ca-certs', '--ciphers', '--graceful-timeout', '--keep-alive', '--insecure-bind', '--quic-bind', '--user', '--group',
    '-u', '-g', '--umask', '-p', '--pid', '--backlog', '--read-timeout', '--max-requests', '--max-requests-jitter',
    '--log-config', '--statsd-host', '--statsd-prefix', '--server-name', '--keep-alive-max-requests']),
  fastapi: new Set(['--host', '--port', '--workers', '--root-path', '--app', '-e', '--entrypoint', '--forwarded-allow-ips',
    '--reload-dir', '--log-config'])
};

function* candidates(root: string, directory = '', depth = 0): Generator<string> {
  let entries;
  try {
    entries = readdirSync(join(root, directory), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return;
  }
  for (const entry of entries) {
    // Dot directories (.github, .venv, .git) and vendored or generated trees are not launch files of this project.
    if (entry.name.startsWith('.') || ignored.has(entry.name)) continue;
    const file = directory + entry.name;
    if (entry.isDirectory()) {
      if (depth < maxDepth) yield* candidates(root, file + '/', depth + 1);
    } else if (entry.isFile() && launchFile(entry.name)) yield file;
  }
}

// Logical lines (shell and Dockerfile `\` continuations joined) with the line number where each starts.
function logicalLines(content: string) {
  const lines: [number, string][] = [];
  let start = 0;
  let text = '';
  content.split(/\r?\n/).forEach((line, index) => {
    if (!text) start = index + 1;
    if (/\\\s*$/.test(line)) text += line.replace(/\\\s*$/, ' ');
    else {
      lines.push([start, text + line]);
      text = '';
    }
  });
  if (text) lines.push([start, text]);
  return lines;
}

function tokens(line: string) {
  // Quotes, brackets and commas of exec-form arrays (`CMD ["uvicorn", "pkg.app:app"]`), YAML flow lists and TOML
  // strings are dropped; `pkg.app:create_app()` keeps its parentheses.
  return line.replace(/["'`,[\]]/g, ' ').replace(/(&&|\|\||;)/g, ' $1 ').split(/\s+/).filter(Boolean);
}

function option(args: string[], index: number, names: string[]) {
  const token = args[index];
  for (const name of names) {
    if (token === name) return args[index + 1] ?? '';
    if (name.startsWith('--') && token.startsWith(name + '=')) return token.slice(name.length + 1);
  }
}

function parse(server: Launch['server'], args: string[], file: string, line: number): Launch | undefined {
  const values = valueOptions[server];
  const positional: string[] = [];
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (token.startsWith('-')) {
      const [name, inline] = token.split(/=(.*)/s, 2);
      if (inline !== undefined) options.set(name, inline);
      else if (values.has(name)) options.set(name, args[++index] ?? '');
      else options.set(name, '');
      continue;
    }
    positional.push(token);
  }
  const launch: Launch = { file, line, server, text: '' };
  if (server === 'fastapi') {
    const [command, ...paths] = positional;
    if (command !== 'run' && command !== 'dev') return;
    const entrypoint = options.get('--entrypoint') ?? options.get('-e');
    launch.app = options.get('--app');
    launch.path = paths[0];
    launch.text = ['fastapi', command, ...paths, ...launch.app ? ['--app', launch.app] : [], ...entrypoint ? ['--entrypoint', entrypoint] : []].join(' ');
    if (paths.length > 1 || paths.some(path => path.includes('$'))) launch.unresolved = 'fastapi path unresolved';
    else if (entrypoint !== undefined) {
      const match = appToken.exec(entrypoint);
      if (!match || match[3] || paths.length || launch.app) launch.unresolved = 'fastapi entrypoint unresolved';
      else launch.target = { module: match[1], attr: match[2], call: false };
    }
    return launch;
  }
  const targets = positional.filter(token => appToken.test(token));
  const target = targets.length === 1 ? appToken.exec(targets[0]) : null;
  const factory = options.has('--factory');
  const dynamic = positional.some(token => token.includes('$'));
  // The program named without an app (`dependencies = ["uvicorn"]`, `uvicorn = "^0.20"`) is not a launch.
  if (!targets.length && !dynamic && !factory) return;
  launch.text = [server, ...targets, ...factory ? ['--factory'] : []].join(' ');
  if (server === 'gunicorn') {
    const worker = options.get('-k') ?? options.get('--worker-class');
    if (!worker || !/uvicorn/i.test(worker)) launch.worker = false;
  }
  const base = options.get('--app-dir') ?? options.get('--chdir') ?? options.get('--pythonpath');
  // A positional built from a variable may be the app or more options (`uvicorn $APP`, `uvicorn app:app $ARGS`).
  if (!target || dynamic) launch.unresolved = `${server} target unresolved`;
  else if (base !== undefined && !['.', './'].includes(posix.normalize(base))) {
    launch.unresolved = `${server} app directory not followed`;
    launch.seed = { module: target[1], base };
  }
  // uvicorn builds the app by calling attr only with --factory, and never calls a `attr()` token; gunicorn and
  // hypercorn call it when the token ends in `()`.
  else if (server === 'uvicorn' ? !!target[3] : factory) {
    launch.unresolved = `${server} target unresolved`;
    launch.seed = { module: target[1] };
  } else launch.target = { module: target[1], attr: target[2], call: server === 'uvicorn' ? factory : !!target[3] };
  return launch;
}

// Words that may precede the server at command position: wrappers that run the rest of the line as a command.
const wrappers = new Set(['exec', 'env', 'sudo', 'nohup', 'time', 'then', 'do', 'else', '{', '(', '!', '--', 'opentelemetry-instrument', 'ddtrace-run']);
const runners = new Set(['poetry', 'pipenv', 'uv', 'pdm', 'hatch', 'rye']);

// The index of the command word of a shell segment, past keys (`web:`, `command:`, `start =`), environment assignments
// and wrappers (`exec`, `sh -c`, `poetry run`, `python -m`). A word anywhere else (`echo uvicorn ...`,
// `logger "uvicorn ..."`) is an argument of another command.
function commandAt(segment: string[], first: boolean) {
  let at = 0;
  if (first && /^-$/.test(segment[at] ?? '')) at++;
  if (first && /^[\w.-]+:$/.test(segment[at] ?? '')) at++;
  else if (first && /^[\w.-]+=$/.test(segment[at] ?? '')) at++;
  else if (first && /^[\w.-]+$/.test(segment[at] ?? '') && segment[at + 1] === '=') at += 2;
  while (at < segment.length) {
    const word = segment[at];
    const name = word.split('/').at(-1)!;
    if (/^[A-Za-z_]\w*=/.test(word) || wrappers.has(name)) at++;
    else if (/^(?:ba|z|da)?sh$/.test(name) && /^-\w*c$/.test(segment[at + 1] ?? '')) at += 2;
    else if (runners.has(name) && segment[at + 1] === 'run') {
      at += 2;
      while (segment[at]?.startsWith('-')) at++;
    } else if (name === 'newrelic-admin' && segment[at + 1] === 'run-program') at += 2;
    else if ((/^python[\d.]*$/.test(name) || /^\$[({]\w+[)}]$/.test(word)) && segment[at + 1] === '-m') at += 2;
    else break;
  }
  return at;
}

const dockerfile = (file: string) => /^Dockerfile(?:[.-][\w.-]+)?$|\.dockerfile$/i.test(posix.basename(file));
const composeFile = (file: string) => /^(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml$/i.test(posix.basename(file));

// Dockerfile instructions in order, with whether a CMD/ENTRYPOINT at that point runs outside the copied build context
// root: a subdirectory of the context copied in (`COPY services/api/ .`), or a WORKDIR other than the destination of
// `COPY . <dir>` (resolved per stage).
function dockerLines(root: string, file: string, content: string) {
  const lines: [number, string, boolean][] = [];
  let workdir = '/';
  let context: string | undefined;
  let moved = false;
  const directories = [posix.dirname(file), '.'];
  for (const [line, text] of logicalLines(content)) {
    const match = /^\s*([A-Za-z]+)\s+(.*)$/.exec(text);
    if (!match) continue;
    const [, instruction, rest] = match;
    const name = instruction.toUpperCase();
    if (name === 'FROM') {
      workdir = '/';
      context = undefined;
      moved = false;
    } else if (name === 'WORKDIR') {
      const value = rest.trim().replace(/^["']|["']$/g, '');
      if (value.includes('$')) moved = true;
      workdir = posix.resolve(workdir, value);
    } else if (name === 'COPY' || name === 'ADD') {
      const words = rest.replace(/["',[\]]/g, ' ').split(/\s+/).filter(Boolean);
      // A copy from another stage or image does not place the build context.
      if (words.some(word => word.startsWith('--from'))) continue;
      const paths = words.filter(word => !word.startsWith('--'));
      const destination = paths.pop();
      if (!destination) continue;
      for (const source of paths) {
        const normalized = posix.normalize(source).replace(/\/+$/, '') || '.';
        if (normalized === '.') context = posix.resolve(workdir, destination);
        else if (directories.some(directory => {
          try {
            return statSync(join(root, directory, normalized)).isDirectory();
          } catch {
            return false;
          }
        })) moved = true;
      }
    } else if (name === 'CMD' || name === 'ENTRYPOINT') {
      lines.push([line, rest, moved || (context !== undefined && context !== workdir)]);
    }
  }
  return lines;
}

// compose `working_dir:` (a container path) or a build context other than the compose file's directory.
function composeChdir(content: string) {
  for (const [, key, value] of content.matchAll(/^\s*(working_dir|build|context):[^\S\n]*([^#\n]*)/gm)) {
    const path = value.trim().replace(/^["']|["']$/g, '');
    if (key === 'working_dir' ? path !== '' : path !== '' && !['.', './'].includes(path)) return true;
  }
  return false;
}

function commands(root: string, content: string, file: string, inBlock = false) {
  const found: Launch[] = [];
  const shell = /\.sh$/.test(file);
  const composeMoved = composeFile(file) && composeChdir(content);
  const lines: [number, string, boolean][] = dockerfile(file) ? dockerLines(root, file, content)
    : logicalLines(content).map(([line, text]) => [line, text, composeMoved]);
  // A compose `command:`/`entrypoint:` written as a block list or block scalar overrides the image's CMD but is not
  // read line by line: it counts as a launch whose target is unknown.
  if (!inBlock && composeFile(file)) {
    for (const match of content.matchAll(/^([^\S\n]*)(command|entrypoint):[^\S\n]*(?:[>|][-+]?)?[^\S\n]*(?:#[^\n]*)?$/gm)) {
      const line = content.slice(0, match.index).split('\n').length;
      const indent = match[1].length;
      const block: string[] = [];
      for (const row of content.slice(match.index + match[0].length).split(/\r?\n/).slice(1)) {
        if (!row.trim() || /^\s*#/.test(row)) continue;
        const rowIndent = /^\s*/.exec(row)![0].length;
        if (rowIndent < indent || rowIndent === indent && !row.trimStart().startsWith('-')) break;
        block.push(row.replace(/^\s*-\s*/, ''));
      }
      const parsed = block.length ? commands(root, block.join(' '), file, true)[0] : undefined;
      const seed = parsed?.target ? { module: parsed.target.module } : parsed?.path ? { path: parsed.path } : parsed?.seed;
      found.push({ file, line, server: 'uvicorn', unresolved: `compose ${match[2]} list not read`, text: match[0].trim(),
        ...composeMoved ? { chdir: true as const } : {}, ...seed ? { seed } : {} });
    }
  }
  // A `cd` in a shell script holds for the lines after it.
  let scriptMoved = false;
  for (const [line, text, fileMoved] of lines) {
    if (/^\s*#/.test(text)) continue;
    const words = tokens(text);
    let moved = fileMoved || scriptMoved;
    let begin = 0;
    for (let index = 0; index <= words.length; index++) {
      if (index < words.length && !separators.has(words[index])) continue;
      const segment = words.slice(begin, index);
      const first = begin === 0;
      begin = index + 1;
      const at = commandAt(segment, first);
      const server = segment[at]?.replace(/^@/, '').split('/').at(-1) ?? '';
      if (/^(?:cd|pushd)$/.test(server)) {
        const target = segment[at + 1];
        if (target === undefined || !['.', './'].includes(target)) {
          moved = true;
          if (shell) scriptMoved = true;
        }
        continue;
      }
      if (!/^(?:uvicorn|gunicorn|hypercorn|fastapi)$/.test(server)) continue;
      const launch = parse(server as Launch['server'], segment.slice(at + 1), file, line);
      if (launch) {
        if (moved) launch.chdir = true;
        found.push(launch);
      }
    }
  }
  return found;
}

function pyprojectScripts(file: string, content: string): ScriptTarget[] {
  const found: ScriptTarget[] = [];
  for (const section of content.matchAll(/^\[(?:project|tool\.poetry)\.scripts\][^\S\n]*$([\s\S]*?)(?=^\[|(?![\s\S]))/gm)) {
    for (const line of section[1].split(/\r?\n/)) {
      const entry = /^\s*[\w.-]+\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)'|\{[^}\n]*\bcallable\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)'))/.exec(line);
      const raw = entry?.[1] ?? entry?.[2] ?? entry?.[3] ?? entry?.[4];
      const match = raw && appToken.exec(raw.trim());
      if (match) found.push({ file, module: match[1] });
    }
  }
  return found;
}

// Server launch commands in the project's launch files, with the file at `limit` when the scan stopped early (some
// launch files were not read, so a disagreeing one may be missing).
export function launchCommands(root: string): { launches: Launch[]; scripts: ScriptTarget[]; limit?: string } {
  const launches: Launch[] = [];
  const scripts: ScriptTarget[] = [];
  let count = 0;
  for (const file of candidates(root)) {
    let size;
    try {
      size = statSync(join(root, file)).size;
    } catch {
      continue;
    }
    if (++count > maxFiles || size > maxBytes) return { launches, scripts, limit: file };
    let content;
    try {
      content = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    launches.push(...commands(root, content, file));
    if (posix.basename(file) === 'pyproject.toml') scripts.push(...pyprojectScripts(file, content));
  }
  return { launches, scripts };
}

// `[tool.fastapi] entrypoint = "module:attr"` in pyproject.toml (fastapi-cli 0.0.34 config.py), read by `fastapi run|dev`
// without a path, --app or --entrypoint.
export function pyprojectEntrypoint(root: string): string | undefined | null {
  let content;
  try {
    content = readFileSync(join(root, 'pyproject.toml'), 'utf8');
  } catch {
    return;
  }
  const section = /^\[tool\.fastapi\][^\S\n]*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(content)?.[1];
  if (section === undefined) return /^\s*\[tool\.fastapi\b|^\s*tool\.fastapi\b/m.test(content) ? null : undefined;
  const value = /^\s*entrypoint\s*=\s*(.*)$/m.exec(section)?.[1];
  if (value === undefined) return;
  return /^["']([^"']*)["']\s*(?:#.*)?$/.exec(value.trim())?.[1] ?? null;
}
