import { classify } from '../VerifiedVersions';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { BACKEND_INDEX_REVISION } from '../../../../mcp/Index';
import { pythonManifestPaths, readPythonManifest } from '../../BackendProbe';
import type { BackendEndpoint, BackendIndex, BackendIssue, BackendLayer, Site } from '../BackendTypes';
import { loadParser } from '../treesitter/Load';
import { argumentsOf, callee, callText, children, definition, descendants, field, keyword, nameOf, positional, statements, stringLiteral, unwrap, type PyModule, type PyNode } from '../treesitter/PySyntax';
import { bindFunction, classMember, dependencyList, Depends, type Dependency } from './Depends';
import { launchCommands, pyprojectEntrypoint, type Launch } from './Launchers';
import { identity, PyModules, ref, site, type Ref, type Scope } from './PyModules';
import { StartEnvironment } from '../StartEnvironment';

const ignored = new Set(['node_modules', 'vendor', 'venv', '__pycache__', 'site-packages', 'build', 'dist']);
const appConstructor = /^(?:fastapi\.(?:applications\.)?FastAPI|starlette\.(?:applications\.)?Starlette)$/;
const routerConstructor = /^fastapi\.(?:routing\.)?APIRouter$/;
const httpMethods = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace'];
const routeOperations = new Set([...httpMethods, 'api_route', 'add_api_route', 'route', 'add_route']);
const inert = new Set(['add_event_handler', 'add_exception_handler', 'exception_handler', 'on_event', 'websocket', 'websocket_route', 'add_api_websocket_route', 'add_websocket_route']);

type Route = {
  path: string; methods: string[]; handler: Ref; binding: Ref; dependencies: Dependency[];
  conditional: boolean; inject: boolean; opaqueHandler: boolean; issues: BackendIssue[]; notes: string[];
  // The path with \0 in place of each prefix at a settings default (see settingsPrefix), and those prefixes.
  loose?: string; overrides?: Override[];
};
// A router prefix at a settings default (`include_router(r, prefix=settings.API_V1_STR)`, `APIRouter(prefix=...)`):
// any env var may set another one, and the routes under it then match other requests.
type Override = { name: string; issue: BackendIssue };
// A mounted ASGI app (`app.mount(path, sub)`, `Mount(path, sub)` in `routes=`). It sits in the router's route list
// before routes[index]: Starlette tries routes in registration order and a Mount matches `^{path}/(?P<path>.*)$`
// (starlette routing.py Mount.__init__ compiles path.rstrip('/') + '/{path:path}') as a full match whatever the
// method, so it answers every request under its path that no earlier route matched fully.
type Mount = {
  index: number; path: string; binding: Ref; conditional: boolean; issues: BackendIssue[]; notes: string[];
  target?: Router; staticFiles?: boolean; label: string;
  // Registered behind a settings flag that is off at the default config (see gateOf): the mount does not exist there.
  off?: BackendIssue;
  // The settings attribute whose default is the mount path (`settings.ADMIN_PREFIX`): any env var may set another one.
  settings?: string;
};
// A settings flag condition that is off at the default config, and the registrations it keeps out.
type Gate = { at: Site; text: string; env: boolean };
// A guard around the statements being scanned, decided at the default config: `runs` says whether they run there,
// `text` is the condition they need. It decides middleware layers only.
type Decision = { at: Site; text: string; runs: boolean };
type PyValue = boolean | number | string | null | { member: string; value: string | number | boolean | null; str: boolean } |
  // A set, tuple or list display of known values.
  { items: PyValue[] };
// `from` names the run script or env file that set a variable read.
type PyDefault = { value: PyValue; env: boolean; from?: string };
const sources = (...parts: (PyDefault | undefined)[]) => {
  const found = [...new Set(parts.flatMap(part => part?.from ? part.from.split('; ') : []))];
  return found.length ? found.join('; ') : undefined;
};
const combine = (value: PyValue, ...parts: (PyDefault | undefined)[]): PyDefault =>
  ({ value, env: parts.some(part => part?.env), from: sources(...parts) });
// The settings instance `self` names in a followed method, its other parameters bound to the call's values, and how many
// settings methods deep the evaluation is.
type SettingsSelf = { cls: Ref; receiver: Ref; name: string; params?: Map<string, PyDefault>; level?: number };
// Settings methods followed through calls inside the settings class (a method calling another one, up to this many).
const METHOD_LEVELS = 3;

const truthy = (value: PyValue): boolean => typeof value === 'object' && value !== null ? 'items' in value ? value.items.length > 0 : true : !!value;
// Python == on default values: Enum members by identity (a str Enum member also equals its string value).
function pyEqual(a: PyValue, b: PyValue): boolean | undefined {
  if (typeof a === 'object' && a !== null && 'items' in a || typeof b === 'object' && b !== null && 'items' in b) return;
  const member = (value: PyValue) => typeof value === 'object' && value !== null && !('items' in value) ? value : undefined;
  const ma = member(a);
  const mb = member(b);
  if (ma && mb) return ma.member === mb.member;
  if (ma || mb) {
    const enumValue = (ma ?? mb)!;
    const other = ma ? b : a;
    return enumValue.str && typeof other === 'string' ? enumValue.value === other : false;
  }
  if (typeof a === 'boolean' || typeof b === 'boolean') return typeof a === typeof b ? a === b : undefined;
  return a === b;
}
type Router = {
  app: boolean; starlette: boolean; binding: Ref; prefix: string; override?: Override; dependencies: Dependency[];
  routes: Route[]; mounts: Mount[]; middleware: BackendLayer[]; issues: BackendIssue[]; notes: string[];
  // FastAPI built-in docs routes, relative to the app (see docsPaths).
  docs: string[];
};

function* pythonFiles(root: string, directory = ''): Generator<string> {
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || ignored.has(entry.name)) continue;
    const file = directory + entry.name;
    if (entry.isDirectory()) yield* pythonFiles(root, file + '/');
    else if (entry.isFile() && entry.name.endsWith('.py')) yield file;
  }
}

// The fastapi version a lockfile pins: undefined when it has no fastapi record, null when it has
// several (forked resolutions, other projects) or one without a version, since the record this
// project uses cannot be told apart.
function lockPin(content: string): string | null | undefined {
  const records = content.split(/^\[\[package\]\]/m).slice(1).filter(record => /^name\s*=\s*["']fastapi["']/m.test(record));
  if (!records.length) return;
  const value = records.length === 1 ? /^version\s*=\s*["']([^"']+)/m.exec(records[0])?.[1] : undefined;
  return value ?? null;
}

// An ancestor lockfile applies only when it resolves this project: a uv workspace member or path
// source (`source = { editable|virtual|directory = "<dir>" }`) or a poetry directory source whose
// path is the indexed root.
function lockCovers(root: string, file: string, content: string) {
  const directory = resolve(root, dirname(file));
  const target = resolve(root);
  for (const record of content.split(/^\[\[package\]\]/m).slice(1)) {
    const paths = file.endsWith('uv.lock') ?
      [/\bsource\s*=\s*\{[^}\n]*\b(?:editable|virtual|directory)\s*=\s*"([^"]+)"/.exec(record)?.[1] ?? ''] :
      /^type\s*=\s*["']directory["']/m.test(record) ? [/^url\s*=\s*["']([^"']+)/m.exec(record)?.[1] ?? ''] : [];
    if (paths.some(path => path && resolve(directory, path) === target)) return true;
  }
  return false;
}

// Release segments of a plain version (`0.115.14`); undefined for pre/post/dev or local labels.
function release(text: string) {
  return /^\d+(?:\.\d+)*$/.test(text) ? text.split('.').map(Number) : undefined;
}

function compare(a: number[], b: number[]) {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

// Whether `pin` satisfies one specifier list (PEP 440 clauses, or poetry `^`/`~`/bare/`*`).
// Anything not understood is unsatisfied, so a doubtful lock pin is never applied.
function satisfies(pin: string, specifier: string, poetry: boolean): boolean {
  const version = release(pin);
  if (!version) return false;
  if (!specifier.trim()) return true;
  return specifier.split(',').map(clause => clause.trim()).every(clause => {
    if (clause === '*') return true;
    const match = /^(===|==|!=|~=|>=|<=|>|<|\^|~)?\s*(\d+(?:\.\d+)*)(\.\*)?$/.exec(clause);
    if (!match) return false;
    const [, given, text, wildcard] = match;
    const op = given ?? (poetry ? '^' : '');
    const bound = text.split('.').map(Number);
    if (wildcard) {
      if (op !== '==' && op !== '!=') return false;
      const same = bound.every((part, index) => (version[index] ?? 0) === part);
      return op === '==' ? same : !same;
    }
    const order = compare(version, bound);
    const upper = (segments: number) => {
      const top = bound.slice(0, segments);
      top[top.length - 1] += 1;
      return compare(version, top) < 0;
    };
    switch (op) {
      case '==': case '===': return order === 0;
      case '!=': return order !== 0;
      case '>=': return order >= 0;
      case '<=': return order <= 0;
      case '>': return order > 0;
      case '<': return order < 0;
      case '~=': return bound.length >= 2 && order >= 0 && upper(bound.length - 1);
      case '~': return order >= 0 && upper(bound.length >= 2 ? 2 : 1);
      case '^': {
        const first = bound.findIndex(part => part !== 0);
        return order >= 0 && upper(first < 0 ? bound.length : first + 1);
      }
      default: return false;
    }
  });
}

// Whether every fastapi the detected version admits is at least `target`: true when a pin or a range's lower bound
// reaches it, false when a pin or an upper bound stays below it, undefined otherwise.
function versionAtLeast(version: BackendIndex['version'], target: number[]): boolean | undefined {
  if (!version.value) return;
  let result: boolean | undefined;
  for (const clause of version.value.split(',').map(part => part.trim())) {
    const match = /^(===|==|>=|<=|>|<|~=|\^|~)?\s*(\d+(?:\.\d+)*)$/.exec(clause);
    if (!match) continue;
    const [, op = '==', text] = match;
    const bound = text.split('.').map(Number);
    const order = compare(bound, target);
    if (op === '==' || op === '===') return order >= 0;
    if (['>=', '>', '~=', '^', '~'].includes(op) && order >= 0) result = true;
    if (op === '<' && order <= 0 || op === '<=' && order < 0) result ??= false;
    if (['~=', '^', '~'].includes(op)) {
      const segments = op === '~=' ? bound.length - 1 : op === '~' ? (bound.length >= 2 ? 2 : 1) : bound.findIndex(part => part !== 0) + 1 || bound.length;
      const top = bound.slice(0, Math.max(segments, 1));
      top[top.length - 1] += 1;
      if (compare(top, target) <= 0) result ??= false;
    }
  }
  return result;
}

// Every fastapi requirement the project's own manifests declare, as [specifier, poetry syntax].
// A mention whose specifier cannot be read yields undefined.
function constraints(content: string): [string, boolean][] | undefined {
  const found: [string, boolean][] = [];
  const mention = /(?<![\w.-])fastapi(?:\[[^\]\n]*\])?(?![\w.-])/gi;
  for (let match; (match = mention.exec(content));) {
    const rest = content.slice(match.index + match[0].length);
    const assignment = /^["']?\s*=\s*/.exec(rest);
    if (assignment && !/^["']?\s*==/.test(rest)) {
      // TOML key (poetry, Pipfile): a string, or an inline table with a version.
      const value = rest.slice(assignment[0].length);
      const text = /^["']([^"'\n]*)["']/.exec(value)?.[1] ??
        (/^\{[^}\n]*\}/.test(value) ? /\bversion\s*=\s*["']([^"'\n]*)["']/.exec(/^\{[^}\n]*\}/.exec(value)![0])?.[1] : undefined);
      if (text === undefined) return;
      found.push([text, true]);
    } else {
      found.push([/^[^"'\n;#]*/.exec(rest)![0].trim(), false]);
    }
  }
  return found;
}

function version(root: string): BackendIndex['version'] {
  let range: string | undefined;
  let exact: string | undefined;
  const ancestors: [string, string][] = [];
  let declared: [string, boolean][] | undefined = [];
  for (const file of pythonManifestPaths(root)) {
    const content = readPythonManifest(root, file) ?? '';
    if (file.includes('/')) {
      ancestors.push([file, content]);
      continue;
    }
    const pinned = /^(?:poetry|uv)\.lock$/.test(file) ? lockPin(content) : undefined;
    if (pinned === null) return { basis: 'unknown', verified: false };
    if (pinned) return { value: pinned, basis: 'lockfile', verified: classify('fastapi', pinned).verified };
    const own = constraints(content);
    declared = own && declared && [...declared, ...own];
    const found = /\bfastapi(?:\[[\w,-]+\])?\s*==\s*(\d+\.\d+\.\d+)\b/i.exec(content)?.[1] ??
      /^\s*fastapi\s*=\s*["']([^"']+)/im.exec(content)?.[1] ??
      /["']fastapi\s*([<>=~!^][^"']+)/i.exec(content)?.[1];
    if (found && /^(?:==\s*)?\d+(?:\.\d+)+$/.test(found.trim())) exact ??= found;
    range ??= found;
  }
  // Nearest ancestor lock first; never over an exact pin at the root, and only when it covers the
  // root. A pin outside a constraint the project declares is a stale lock: the version is unknown.
  if (!exact) {
    for (const [file, content] of ancestors) {
      const pinned = lockCovers(root, file, content) ? lockPin(content) : undefined;
      if (pinned === null) return { basis: 'unknown', verified: false };
      if (pinned && !declared?.every(([specifier, poetry]) => satisfies(pinned, specifier, poetry))) {
        return { basis: 'unknown', verified: false };
      }
      // An ancestor lock is version evidence only: which interpreter and lock resolution this
      // project runs is not verified, so no verified profile is applied (semantics not verified).
      if (pinned) return { value: pinned, basis: 'ancestor lockfile', verified: false };
    }
  }
  return range ? { value: range, basis: 'manifest-range', verified: classify('fastapi', range).verified } :
    { basis: 'unknown', verified: false };
}

// Calls a helper body makes when it runs: nested definitions only contribute their decorators.
function* executed(node: PyNode): Generator<PyNode> {
  yield node;
  for (const child of children(node)) {
    if (child.type === 'decorated_definition') {
      for (const decorator of children(child).filter(entry => entry.type === 'decorator')) yield* executed(decorator);
    } else if (!['function_definition', 'class_definition', 'lambda'].includes(child.type)) yield* executed(child);
  }
}

// Calls a factory's returned value is built from as an app wrapper (`Outer(Inner(app))`, either branch of a
// conditional) that are not local functions. servedApp reports them as ASGI wrappers when the app is served, so the
// return statement does not report them again.
function servedSpine(node: PyNode, local: (call: PyNode) => boolean, spine = new Set<number>()): Set<number> {
  const value = unwrap(node) ?? node;
  if (value.type === 'conditional_expression') {
    const [yes, , no] = children(value);
    for (const branch of [yes, no]) if (branch) servedSpine(branch, local, spine);
  } else if (value.type === 'call' && !local(value)) {
    spine.add(value.id);
    for (const arg of argumentsOf(value)) {
      const inner = arg.type === 'keyword_argument' ? field(arg, 'value') : arg;
      if (inner) servedSpine(inner, local, spine);
    }
  }
  return spine;
}

// FastAPI.frontend / APIRouter.frontend first ship in fastapi 0.138.0 (absent in 0.137.0
// applications.py and routing.py; 0.138.0 applications.py:1222, routing.py:2436).
function hasFrontend(version: BackendIndex['version']) {
  const parts = version.value && /^(?:==\s*)?(\d+)\.(\d+)\.(\d+)$/.exec(version.value.trim());
  if (!parts) return false;
  const [major, minor] = [Number(parts[1]), Number(parts[2])];
  return major > 0 || minor >= 138;
}

function* returns(node: PyNode): Generator<PyNode> {
  if (node.type === 'return_statement') yield node;
  else if (!['function_definition', 'class_definition', 'decorated_definition'].includes(node.type)) {
    for (const child of children(node)) yield* returns(child);
  }
}

class Registration {
  readonly routers = new Map<string, Router>();
  private readonly visited = new Set<Scope>();
  private readonly activeFactories = new Set<string>();
  private readonly activeHelpers = new Set<string>();
  // Call sites whose function body has already run, as a helper or as an app factory, so each adds its layers once.
  private readonly evaluatedCalls = new Set<string>();
  // Scopes of app factory bodies: their returned value is reported when it is served (see servedApp).
  private readonly factoryScopes = new Set<Scope>();

  private readonly bindings = new Map<Scope, Map<string, Router | undefined>>();
  private readonly wrappers = new Map<Router, BackendIssue[]>();
  private readonly wrappedCalls = new Map<string, Router>();
  private readonly wrappedBindings = new Map<Scope, Map<string, Router>>();
  private readonly launches: Ref[] = [];
  private readonly registrationFiles = new Map<Router, Set<string>>();
  private readonly routeDecorators = new Set<string>();
  // Registration traversal stopped at a depth or size limit: every app keeps a partial at the call site.
  private readonly cutoffs: BackendIssue[] = [];
  // Per-iteration scopes of unrolled `for` loops (see unroll): names they do not bind resolve in the enclosing scope.
  private readonly loops = new Set<Scope>();
  // Apps mounted in another app: served through it, not as applications of their own.
  private readonly mounted = new Set<Router>();
  // Apps built by argument-free calls of each app factory (keyed by the function), for launch commands that call it.
  private readonly factoryCalls = new Map<string, Set<Router>>();
  // App factories the project calls anywhere, with or without arguments.
  private readonly calledFactories = new Set<string>();
  // The innermost-first settings gate that is off at the default config around the statements being scanned, carried
  // into the helpers they call (a helper body runs only when its call does). Factory and module bodies start without.
  private gate?: Gate;
  // Guards decided at the default config around the statements being scanned, and whether any other conditional
  // (an undecided guard, an earlier return) encloses them. Reset with the gate.
  private decided: Decision[] = [];
  private undecided = false;
  // applications() selected the served app from launch targets that all agree.
  launchResolved = false;
  // Launch sites whose targets are unresolved or disagree, reported when no single route answers.
  readonly launchConflicts: BackendIssue[] = [];

  constructor(private readonly modules: PyModules, private readonly root: string, private readonly frontend = false) {}

  private value(value: Ref | undefined) {
    return this.modules.local(value);
  }

  private issue(issues: BackendIssue[], reason: string, binding: Ref) {
    issues.push({ ...site(binding), reason });
  }

  private cutoff(reason: string, binding: Ref) {
    const at = site(binding);
    if (!this.cutoffs.some(issue => issue.file === at.file && issue.line === at.line && issue.reason === reason)) {
      this.cutoffs.push({ ...at, reason });
    }
  }

  private settingsClass(candidate: Ref, seen = new Set<string>()): boolean {
    if (seen.has(identity(candidate)) || seen.size >= 12) return false;
    const path = new Set(seen).add(identity(candidate));
    return children(field(candidate.node, 'superclasses')).some(base => {
      const value = this.modules.resolve(ref(candidate.scope, base));
      return !!value && ('external' in value ? /^pydantic(?:_settings|\.env_settings)?\.BaseSettings$/.test(value.external) :
        'node' in value && value.node.type === 'class_definition' && this.settingsClass(value, path));
    });
  }

  private settingsProperty(value: Ref, name: string, issues?: BackendIssue[]) {
    const target = this.settingsTarget(value);
    return target && this.settingsMember(target.cls, target.receiver, name, issues);
  }

  // The BaseSettings class and the call that builds the instance an attribute (`settings.X`, `get_settings().X`) reads.
  private settingsTarget(value: Ref): { cls: Ref; receiver: Ref } | undefined {
    const object = field(value.node, 'object');
    const receiver = this.value(object && ref(value.scope, object));
    if (receiver?.node.type !== 'call') return;
    const fn = callee(receiver.node);
    const target = this.value(fn && ref(receiver.scope, fn));
    if (target?.node.type === 'class_definition' && this.settingsClass(target)) {
      if (overridesSettings(receiver.node)) return;
      return { cls: target, receiver };
    }
    if (target?.node.type === 'function_definition') {
      const annotation = field(target.node, 'return_type');
      const cls = this.value(annotation && ref(target.scope, annotation));
      if (cls?.node.type !== 'class_definition' || !this.settingsClass(cls)) return;
      // The class default holds only when every return builds the class without field values (e.g. an lru_cache'd
      // `return Settings()`); `Settings(prefix="/x")` or any other return may override it.
      const body = field(target.node, 'body');
      const returns = body ? [...descendants(body)].filter(node => node.type === 'return_statement') : [];
      const plain = returns.length > 0 && returns.every(node => {
        const value = unwrap(children(node)[0]);
        if (value?.type !== 'call' || overridesSettings(value)) return false;
        const fn = callee(value);
        return this.value(fn && ref(target.scope, fn))?.node === cls.node;
      });
      if (plain) return { cls, receiver };
    }
  }

  private settingsMember(cls: Ref, receiver: Ref, name: string, issues?: BackendIssue[]) {
    if (issues) {
      const config = classMember(this.modules, cls, 'Config');
      const envFile = config?.node.type === 'class_definition' && classMember(this.modules, config, 'env_file');
      const modelConfig = classMember(this.modules, cls, 'model_config');
      const envEntry = modelConfig?.node.type === 'dictionary' &&
        children(modelConfig.node).find(entry => stringLiteral(field(entry, 'key')) === 'env_file');
      const configured = keyword(receiver.node, '_env_file') ??
        (modelConfig && keyword(modelConfig.node, 'env_file')) ??
        (envEntry ? field(envEntry, 'value') : undefined) ?? (envFile || undefined)?.node;
      const files = configured?.type === 'tuple' || configured?.type === 'list' ? children(configured) :
        configured && configured.type !== 'none' ? [configured] : [];
      if (statSync(join(this.root, '.env'), { throwIfNoEntry: false })?.isFile()) {
        issues.push({ file: '.env', line: 1, reason: 'settings prefix may be overridden by env file' });
      }
      for (const file of files) {
        const path = stringLiteral(file);
        if (!path) this.issue(issues, 'settings env_file unresolved', ref(cls.scope, file));
        else if (path !== '.env' || !issues.some(issue => issue.file === '.env')) {
          issues.push({ file: path, line: 1, reason: 'settings prefix may be overridden by env file' });
        }
      }
    }
    return classMember(this.modules, cls, name);
  }

  // The default a settings field declares: its value, or the default of `Field(default)` / `Field(default=...)`
  // (pydantic). `Field(...)` (required) and `default_factory=` have no literal default.
  private settingsDefault(member: Ref): Ref | undefined {
    if (member.node.type !== 'call') return member;
    if (!/^pydantic(?:\.fields)?\.Field$/.test(this.modules.constructorName(member) ?? '') || keyword(member.node, 'default_factory') ||
        argumentsOf(member.node).some(arg => arg.type.endsWith('_splat'))) return;
    const value = positional(member.node) ?? keyword(member.node, 'default');
    return value && value.type !== 'ellipsis' ? ref(member.scope, value) : undefined;
  }

  // The value at the default config of a condition on a boolean settings field (`settings.METRICS_ENABLE`,
  // `not get_settings().DEBUG`): the class attribute or Field default, read as for settings paths. The value of
  // anything else is unknown.
  private condition(scope: Scope, node: PyNode | undefined): { value: boolean; flag: string; negate: boolean; env: boolean } | undefined {
    let value = unwrap(node);
    let negate = false;
    while (value?.type === 'not_operator') {
      negate = !negate;
      value = unwrap(field(value, 'argument'));
    }
    if (value?.type !== 'attribute') return;
    const resolved = this.value(ref(scope, value));
    if (resolved?.node.type !== 'attribute') return;
    const issues: BackendIssue[] = [];
    const member = this.settingsProperty(resolved, field(resolved.node, 'attribute')?.text ?? '', issues);
    const fallback = member && this.settingsDefault(member)?.node;
    if (!fallback || !['true', 'false'].includes(fallback.type)) return;
    return { value: (fallback.type === 'true') !== negate, flag: value.text, negate, env: issues.length > 0 };
  }

  // Whether code writes environment variables in ways not read statically: os.environ writes, putenv.
  private envWritten?: boolean;
  private environmentWritten() {
    this.envWritten ??= [...this.modules.modules.values()].some(scope =>
      /\bos\.environ\s*\[[^\]\n]*\]\s*=(?!=)|\bos\.environ\.(?:setdefault|update)\s*\(|\bos\.putenv\s*\(/
        .test(scope.module.tree.rootNode.text));
    return this.envWritten;
  }

  // Env files python-dotenv loads into the environment: `load_dotenv()` (or `load_dotenv(find_dotenv())`) searches from
  // the calling module's directory up to the project root; `load_dotenv("path")` reads that path. Null for any other form.
  private dotenvLoads?: (string | null)[];
  private dotenvFiles() {
    if (this.dotenvLoads) return this.dotenvLoads;
    const files: (string | null)[] = [];
    for (const scope of this.modules.modules.values()) {
      const text = scope.module.tree.rootNode.text;
      for (const match of text.matchAll(/\bload_dotenv\s*\(([^()]*(?:\([^()]*\))?[^()]*)\)/g)) {
        const args = match[1].trim();
        if (!args || /^find_dotenv\(\s*\)$/.test(args)) {
          const parts = scope.module.file.split('/').slice(0, -1);
          for (let index = parts.length; index >= 0; index--) files.push([...parts.slice(0, index), '.env'].join('/'));
          continue;
        }
        const path = /^(?:dotenv_path\s*=\s*)?(?:r|f)?["']([^"'{}]+)["']$/.exec(args);
        files.push(path ? path[1] : null);
      }
    }
    this.dotenvLoads = files;
    return files;
  }

  private startEnv?: StartEnvironment;
  // An environment variable at the default configuration: set by the default start command or a loaded env file,
  // else unset. Undefined when another run target sets it or code writes the environment.
  private envValue(name: string, settingsFiles: readonly (string | null)[] = [], caseInsensitive = false): PyDefault | undefined {
    if (this.environmentWritten()) return;
    this.startEnv ??= new StartEnvironment(this.root);
    const found = this.startEnv.lookup(name, [...this.dotenvFiles(), ...settingsFiles], { caseInsensitive });
    if (found.kind === 'unknown') return;
    if (found.kind === 'unset') return { value: null, env: true };
    return { value: found.value, env: true, from: `${name}=${found.value} from ${found.source}` };
  }

  // The env files a settings class reads, highest priority first (pydantic gives later `env_file` entries priority):
  // a configured `env_file` (class Config, model_config or the `_env_file` argument). Null for a non-literal path.
  private settingsEnvFiles(cls: Ref, receiver: Ref): (string | null)[] {
    const config = classMember(this.modules, cls, 'Config');
    const envFile = config?.node.type === 'class_definition' && classMember(this.modules, config, 'env_file');
    const modelConfig = classMember(this.modules, cls, 'model_config');
    const envEntry = modelConfig?.node.type === 'dictionary' &&
      children(modelConfig.node).find(entry => stringLiteral(field(entry, 'key')) === 'env_file');
    const argument = keyword(receiver.node, '_env_file');
    const option = modelConfig && (keyword(modelConfig.node, 'env_file') ?? (envEntry ? field(envEntry, 'value') : undefined));
    const configured = argument ? ref(receiver.scope, argument) : option ? ref(modelConfig!.scope, option) : envFile || undefined;
    return configured ? this.envFilePaths(configured.scope, configured.node).reverse() : [];
  }

  // The project-relative paths an `env_file` option names: string literals (relative to the working directory, the
  // project root), tuples or lists of paths, pathlib paths built from `Path(__file__)` (`.parent`, `.parents[n]`,
  // `.resolve()`, `/ "name"`), and a module-level name assigned on every branch of an if/elif/else chain, the branch
  // taken at the default config. Null for a path that cannot be read.
  private envFilePaths(scope: Scope, node: PyNode | undefined, depth = 0): (string | null)[] {
    node = unwrap(node);
    if (!node || node.type === 'none') return [];
    if (depth > 8) return [null];
    if (node.type === 'tuple' || node.type === 'list') return children(node).flatMap(item => this.envFilePaths(scope, item, depth + 1));
    if (node.type === 'identifier') {
      const branch = this.branchAssignment(scope, node);
      if (branch === null) return [null];
      if (branch) return this.envFilePaths(branch.scope, branch.node, depth + 1);
      const resolved = this.value(ref(scope, node));
      if (resolved && (resolved.node.id !== node.id || resolved.scope.module !== scope.module)) return this.envFilePaths(resolved.scope, resolved.node, depth + 1);
    }
    const path = this.pathOf(scope, node, depth);
    return [path ?? null];
  }

  // A filesystem path expression as a project-relative path: a string literal, `Path(...)`/`PurePath(...)` of paths,
  // `__file__`, `.parent`, `.parents[n]`, `.resolve()`/`.absolute()`, `/` and `joinpath`, os.path.join/dirname/abspath.
  private pathOf(scope: Scope, input: PyNode | undefined, depth: number): string | undefined {
    const node = unwrap(input);
    if (!node || depth > 12) return;
    const literal = stringLiteral(node);
    if (literal !== undefined) return literal && !/[\\$~]/.test(literal) ? posix.normalize(literal) : undefined;
    if (node.type === 'identifier') {
      if (node.text === '__file__' && !this.modules.resolve(ref(scope, node))) return scope.module.file;
      const resolved = this.value(ref(scope, node));
      if (!resolved || resolved.node.id === node.id && resolved.scope.module === scope.module) return;
      return this.pathOf(resolved.scope, resolved.node, depth + 1);
    }
    if (node.type === 'attribute' && field(node, 'attribute')?.text === 'parent') {
      const base = this.pathOf(scope, field(node, 'object'), depth + 1);
      return base === undefined ? undefined : posix.join(base, '..');
    }
    if (node.type === 'subscript') {
      const value = unwrap(field(node, 'value'));
      const index = unwrap(field(node, 'subscript'));
      if (value?.type !== 'attribute' || field(value, 'attribute')?.text !== 'parents' || index?.type !== 'integer' || !/^\d+$/.test(index.text)) return;
      const base = this.pathOf(scope, field(value, 'object'), depth + 1);
      return base === undefined ? undefined : posix.join(base, ...Array(Number(index.text) + 1).fill('..'));
    }
    if (node.type === 'binary_operator' && node.children.some(child => child?.type === '/')) {
      const left = this.pathOf(scope, field(node, 'left'), depth + 1);
      const right = left === undefined ? undefined : this.pathOf(scope, field(node, 'right'), depth + 1);
      return right === undefined || right.startsWith('/') ? undefined : posix.join(left!, right);
    }
    if (node.type !== 'call') return;
    const fn = callee(node);
    const args = argumentsOf(node);
    if (args.some(arg => arg.type === 'keyword_argument' || arg.type.endsWith('_splat'))) return;
    const join = (parts: PyNode[]) => {
      const paths = parts.map(part => this.pathOf(scope, part, depth + 1));
      if (!paths.length || paths.some((path, index) => path === undefined || index > 0 && path.startsWith('/'))) return;
      return posix.join(...paths as string[]);
    };
    const name = fn && this.modules.external(ref(scope, fn));
    if (name && /^pathlib\.(?:Pure)?(?:Posix)?Path$/.test(name) || name === 'os.path.join') return join(args);
    if (name === 'os.path.dirname' && args.length === 1) {
      const base = this.pathOf(scope, args[0], depth + 1);
      return base === undefined ? undefined : posix.join(base, '..');
    }
    if ((name === 'os.path.abspath' || name === 'os.path.realpath' || fn?.type === 'identifier' && fn.text === 'str' && !this.value(ref(scope, fn))) && args.length === 1) {
      return this.pathOf(scope, args[0], depth + 1);
    }
    if (fn?.type !== 'attribute') return;
    const method = field(fn, 'attribute')?.text;
    if ((method === 'resolve' || method === 'absolute') && !args.length) return this.pathOf(scope, field(fn, 'object'), depth + 1);
    if (method === 'joinpath' && args.length) return join([field(fn, 'object')!, ...args]);
  }

  // The value a module-level name holds when it is assigned on every branch of one top-level if/elif/else chain (and
  // nowhere else in the module): the assignment in the branch whose condition holds at the default config, conditions
  // tried in order. Null when the chain or a condition cannot be decided; undefined when the name is not bound that way.
  private branchAssignment(scope: Scope, name: PyNode): Ref | null | undefined {
    let owner: Scope | undefined = scope;
    while (owner && !owner.locals.has(name.text) && !owner.args?.has(name.text)) owner = owner.parent;
    if (!owner || owner.parent || owner.args?.has(name.text) || owner.locals.get(name.text)) return;
    const module = owner;
    const root = module.module.tree.rootNode;
    if (new RegExp(`\\b(?:global|nonlocal)\\s+(?:\\w+\\s*,\\s*)*${name.text}\\b`).test(root.text)) return null;
    // Assignments to the name in a statement (not inside nested functions or classes, which bind their own names).
    const assigns = (node: PyNode) => [...descendants(node)].filter(entry =>
      ['assignment', 'augmented_assignment', 'named_expression', 'for_statement', 'with_item', 'as_pattern', 'import_from_statement', 'import_statement'].includes(entry.type) &&
      (entry.type === 'named_expression' ? field(entry, 'name') : entry.type.startsWith('import') ? entry : field(entry, 'left') ?? field(entry, 'alias') ?? entry)?.text
        .split(/[^\w]+/).includes(name.text));
    const chains = statements(root).filter(statement => assigns(statement).length);
    const chain = chains[0];
    if (chains.length !== 1 || chain.type !== 'if_statement') return null;
    if (scope.module === module.module && name.startIndex < chain.endIndex) return null;
    const branches: { condition?: PyNode; body: PyNode | undefined }[] = [{ condition: field(chain, 'condition'), body: field(chain, 'consequence') }];
    for (const clause of children(chain)) {
      if (clause.type === 'elif_clause') branches.push({ condition: field(clause, 'condition'), body: field(clause, 'consequence') });
      else if (clause.type === 'else_clause') branches.push({ body: field(clause, 'body') });
    }
    if (branches[branches.length - 1].condition) return null;
    for (const branch of branches) {
      let taken = !branch.condition;
      if (branch.condition) {
        const found = this.defaultOf(module, branch.condition);
        if (!found) return null;
        taken = truthy(found.value);
      }
      if (!taken) continue;
      const body = branch.body ? children(branch.body) : [];
      const direct = body.filter(statement => assigns(statement).length);
      const assignment = direct.length === 1 && direct[0].type === 'expression_statement' ? children(direct[0])[0] : undefined;
      const left = assignment?.type === 'assignment' ? field(assignment, 'left') : undefined;
      const right = assignment && field(assignment, 'right');
      if (left?.type !== 'identifier' || left.text !== name.text || !right || right.type === 'assignment' || assigns(right).length) return null;
      return ref(module, right);
    }
    return null;
  }

  // A literal option of a settings class (model_config entry or class Config attribute): a string, a boolean, or null
  // when it is set to something else.
  private settingsOption(cls: Ref, name: string): string | boolean | null | undefined {
    const config = classMember(this.modules, cls, 'Config');
    const old = config?.node.type === 'class_definition' ? classMember(this.modules, config, name) : undefined;
    const modelConfig = classMember(this.modules, cls, 'model_config');
    const entry = modelConfig?.node.type === 'dictionary' ?
      children(modelConfig.node).find(item => stringLiteral(field(item, 'key')) === name) : undefined;
    const node = (modelConfig && modelConfig.node.type !== 'dictionary' ? keyword(modelConfig.node, name) : undefined) ??
      (entry ? field(entry, 'value') : undefined) ?? old?.node;
    if (!node) return;
    if (node.type === 'true' || node.type === 'false') return node.type === 'true';
    return stringLiteral(node) ?? null;
  }

  // A settings field at the default configuration: the environment variable pydantic reads for it (prefix + name, or
  // a literal alias) parsed by the field's annotation, else its declared default.
  private settingsField(cls: Ref, receiver: Ref, member: Ref, name: string, depth: number): PyDefault | undefined {
    const prefix = this.settingsOption(cls, 'env_prefix') ?? '';
    const sensitive = this.settingsOption(cls, 'case_sensitive') ?? false;
    if (typeof prefix !== 'string' || typeof sensitive !== 'boolean') return;
    let variable = prefix + name;
    if (member.node.type === 'call') {
      const alias = keyword(member.node, 'validation_alias') ?? keyword(member.node, 'alias') ?? keyword(member.node, 'env');
      if (alias) {
        const literal = stringLiteral(alias);
        if (literal === undefined) return;
        variable = literal;
      }
    }
    const found = this.envValue(variable, this.settingsEnvFiles(cls, receiver), !sensitive);
    if (!found) return;
    if (found.value === null) {
      const fallback = this.settingsDefault(member);
      const value = fallback && this.defaultOf(fallback.scope, fallback.node, depth + 1);
      return value && { value: value.value, env: true, from: value.from };
    }
    const assignment = member.node.parent?.type === 'assignment' ? member.node.parent : undefined;
    const annotation = unwrap(assignment && field(assignment, 'type'));
    const raw = String(found.value);
    const type = annotation?.type === 'type' ? unwrap(children(annotation)[0]) : annotation;
    if (type?.type === 'identifier' && ['bool', 'str', 'int'].includes(type.text) && !this.value(ref(member.scope, type))) {
      if (type.text === 'str') return found;
      if (type.text === 'int') return /^-?\d+$/.test(raw.trim()) ? { ...found, value: Number(raw) } : undefined;
      const value = /^(?:1|true|yes|on|t|y)$/i.test(raw.trim()) ? true : /^(?:0|false|no|off|f|n)$/i.test(raw.trim()) ? false : undefined;
      return value === undefined ? undefined : { ...found, value };
    }
    const enumType = type && this.value(ref(member.scope, type));
    if (enumType?.node.type !== 'class_definition' || !this.enumClass(enumType)) return;
    const body = field(enumType.node, 'body');
    for (const statement of children(body)) {
      const assign = statement.type === 'expression_statement' ? children(statement)[0] : undefined;
      if (assign?.type !== 'assignment') continue;
      const left = field(assign, 'left');
      const literal = this.defaultOf(enumType.scope, field(assign, 'right'), depth + 1);
      if (left?.type !== 'identifier' || !literal) continue;
      if (String(literal.value) === raw) {
        return { ...found, value: { member: `${identity(enumType)}.${left.text}`, value: literal.value as string | number | boolean | null,
          str: this.enumClass(enumType) === 'str' } };
      }
    }
  }

  // The value of an expression at the default config: environment variables unset, settings fields at their declared
  // defaults, Enum members, and no-argument settings methods and properties whose body is a single return. `env` holds
  // when the environment or settings may change it. Anything else is unknown.
  private defaultOf(scope: Scope, node: PyNode | undefined, depth = 0, self?: SettingsSelf): PyDefault | undefined {
    node = unwrap(node);
    if (!node || depth > 10) return;
    switch (node.type) {
      case 'true': case 'false': return { value: node.type === 'true', env: false };
      case 'none': return { value: null, env: false };
      case 'integer': return /^\d+$/.test(node.text) ? { value: Number(node.text), env: false } : undefined;
      case 'string': {
        const value = stringLiteral(node);
        return value === undefined || value.includes('\\') ? undefined : { value, env: false };
      }
      case 'set': case 'tuple': case 'list': {
        const items = children(node).map(item => item.type.endsWith('splat') ? undefined : this.defaultOf(scope, item, depth + 1, self));
        if (items.some(item => !item)) return;
        return combine({ items: items.map(item => item!.value) }, ...items);
      }
      case 'not_operator': {
        const inner = this.defaultOf(scope, field(node, 'argument'), depth + 1, self);
        return inner && { ...inner, value: !truthy(inner.value) };
      }
      case 'boolean_operator': {
        const and = node.children.some(child => child?.type === 'and');
        const left = this.defaultOf(scope, field(node, 'left'), depth + 1, self);
        if (!left) return;
        if (truthy(left.value) !== and) return left;
        const right = this.defaultOf(scope, field(node, 'right'), depth + 1, self);
        return right && combine(right.value, left, right);
      }
      case 'comparison_operator': {
        const operands = children(node);
        const operator = node.children.filter(child => child && !child.isNamed).map(child => child!.type).join(' ');
        if (operands.length !== 2) return;
        if (operator === 'in' || operator === 'not in') {
          const key = this.defaultOf(scope, operands[0], depth + 1, self);
          if (!key) return;
          if (this.environ(scope, operands[1])) {
            if (typeof key.value !== 'string') return;
            const found = this.envValue(key.value);
            return found && { ...found, value: (found.value !== null) === (operator === 'in') };
          }
          // Membership in a set, tuple or list of known values (or a substring of a known string).
          const container = this.defaultOf(scope, operands[1], depth + 1, self);
          if (!container) return;
          let found: boolean | undefined;
          if (typeof container.value === 'string' && typeof key.value === 'string') found = container.value.includes(key.value);
          else if (typeof container.value === 'object' && container.value !== null && 'items' in container.value) {
            const equal = container.value.items.map(item => pyEqual(key.value, item));
            found = equal.includes(true) ? true : equal.every(item => item === false) ? false : undefined;
          }
          return found === undefined ? undefined : combine(found === (operator === 'in'), key, container);
        }
        const left = this.defaultOf(scope, operands[0], depth + 1, self);
        const right = left && this.defaultOf(scope, operands[1], depth + 1, self);
        if (!left || !right) return;
        if (operator === 'is' || operator === 'is not') {
          if (left.value !== null && right.value !== null) return;
          return combine((left.value === right.value) === (operator === 'is'), left, right);
        }
        const equal = pyEqual(left.value, right.value);
        if (equal === undefined || operator !== '==' && operator !== '!=') return;
        return combine(equal === (operator === '=='), left, right);
      }
      case 'call': return this.defaultCall(scope, node, depth, self);
      case 'identifier': case 'attribute': {
        if (node.type === 'identifier' && self?.params?.has(node.text)) return self.params.get(node.text);
        if (node.type === 'attribute' && self) {
          const object = unwrap(field(node, 'object'));
          if (object?.type === 'identifier' && object.text === self.name) {
            return this.settingsValue(self.cls, self.receiver, field(node, 'attribute')?.text ?? '', depth);
          }
        }
        if (self && node.type === 'identifier' && node.text === self.name) return;
        const resolved = this.value(ref(scope, node));
        if (!resolved) return;
        if (resolved.node.id !== node.id || resolved.scope.module !== scope.module) {
          if (resolved.node.type === 'attribute' || resolved.node.type === 'identifier') {
            if (resolved.node.id === node.id) return;
          }
          return this.defaultOf(resolved.scope, resolved.node, depth + 1);
        }
        if (node.type !== 'attribute') return;
        const name = field(node, 'attribute')?.text ?? '';
        const owner = this.value(ref(scope, field(node, 'object')!));
        if (owner?.node.type === 'class_definition' && this.enumClass(owner)) {
          const member = classMember(this.modules, owner, name);
          const literal = member && member.node.type !== 'function_definition' ? this.defaultOf(member.scope, member.node, depth + 1) : undefined;
          if (!literal) return;
          return { value: { member: `${identity(owner)}.${name}`, value: literal.value as string | number | boolean | null,
            str: this.enumClass(owner) === 'str' }, env: false };
        }
        const target = this.settingsTarget(resolved);
        return target && this.settingsValue(target.cls, target.receiver, name, depth);
      }
    }
  }

  // `os.environ` (the mapping itself).
  private environ(scope: Scope, node: PyNode | undefined) {
    return !!node && this.modules.external(ref(scope, node)) === 'os.environ';
  }

  // The member of an Enum class `EnumClass(value)` returns: the member itself, or the member whose value equals it.
  // Undefined when no member matches (the call raises) or a member value cannot be read.
  private enumMember(cls: Ref, value: PyValue, depth: number): PyValue | undefined {
    const prefix = `${identity(cls)}.`;
    if (typeof value === 'object' && value !== null) return !('items' in value) && value.member.startsWith(prefix) && !value.member.slice(prefix.length).includes('.') ? value : undefined;
    for (const statement of children(field(cls.node, 'body'))) {
      const assign = statement.type === 'expression_statement' ? children(statement)[0] : undefined;
      if (assign?.type !== 'assignment') continue;
      const left = field(assign, 'left');
      if (left?.type !== 'identifier') continue;
      const literal = this.defaultOf(cls.scope, field(assign, 'right'), depth + 1);
      if (!literal || typeof literal.value === 'object' && literal.value !== null) return;
      if (literal.value === value) return { member: `${prefix}${left.text}`, value: literal.value, str: this.enumClass(cls) === 'str' };
    }
  }

  // An Enum subclass: 'str' when it also derives from str (members compare equal to their values), else 'enum'.
  private enumClass(cls: Ref): 'str' | 'enum' | undefined {
    const bases = children(field(cls.node, 'superclasses'));
    let found: 'str' | 'enum' | undefined;
    let str = false;
    for (const base of bases) {
      if (base.type === 'identifier' && base.text === 'str') str = true;
      const external = this.modules.external(ref(cls.scope, base));
      if (external && /^enum\.(?:Enum|StrEnum|IntEnum)$/.test(external)) {
        found = 'enum';
        if (external === 'enum.StrEnum') str = true;
      }
    }
    return found && (str ? 'str' : 'enum');
  }

  // Whether a settings class (or a base) may replace field values after defaults: validators, a custom __init__ or
  // model_post_init, or extra settings sources.
  private settingsRewritten(cls: Ref, seen = new Set<string>()): boolean {
    if (seen.has(identity(cls)) || seen.size > 12) return true;
    seen.add(identity(cls));
    if (/@\s*(?:\w+\.)*(?:validator|root_validator|field_validator|model_validator)\b|\bdef\s+(?:__init__|model_post_init|settings_customise_sources|customise_sources)\b/
      .test(cls.node.text)) return true;
    return children(field(cls.node, 'superclasses')).some(base => {
      const parent = this.value(ref(cls.scope, base));
      return parent?.node.type === 'class_definition' && this.settingsRewritten(parent, seen);
    });
  }

  // A settings field at its declared default, or a no-argument property whose body is a single return.
  private settingsValue(cls: Ref, receiver: Ref, name: string, depth: number): PyDefault | undefined {
    if (this.environmentWritten() || this.settingsRewritten(cls) || depth > 8) return;
    const member = this.settingsMember(cls, receiver, name);
    if (!member) return;
    if (member.node.type === 'function_definition') {
      const decorated = member.node.parent?.type === 'decorated_definition' ? member.node.parent : undefined;
      if (!decorated || !children(decorated).some(child => child.type === 'decorator' && /^@\s*(?:property|cached_property|functools\.cached_property)\s*$/.test(child.text))) return;
      return this.methodValue(cls, receiver, member, depth);
    }
    return this.settingsField(cls, receiver, member, name, depth);
  }

  // A settings method or property whose body is a single return, its parameters after self bound to the call's
  // arguments (positional or keyword, else the parameter's default).
  private methodValue(cls: Ref, receiver: Ref, method: Ref, depth: number, call?: { scope: Scope; node: PyNode; self?: SettingsSelf }, level = 1): PyDefault | undefined {
    if (level > METHOD_LEVELS + 1 || method.node.text.match(/^\s*async\b/)) return;
    const parameters = children(field(method.node, 'parameters'));
    if (!parameters.length || parameters[0].type !== 'identifier') return;
    const args = call ? argumentsOf(call.node) : [];
    const positionalArgs = args.filter(arg => arg.type !== 'keyword_argument');
    if (positionalArgs.length > parameters.length - 1) return;
    const params = new Map<string, PyDefault>();
    const used = new Set<string>();
    for (const [index, parameter] of parameters.slice(1).entries()) {
      if (!['identifier', 'typed_parameter', 'default_parameter', 'typed_default_parameter'].includes(parameter.type)) return;
      const name = parameter.type === 'identifier' ? parameter.text : parameter.type === 'typed_parameter' ?
        children(parameter).find(child => child.type === 'identifier')?.text : field(parameter, 'name')?.text;
      if (!name) return;
      const named = args.find(arg => arg.type === 'keyword_argument' && nameOf(arg) === name);
      const argument = positionalArgs[index] ?? (named && field(named, 'value'));
      if (named) used.add(name);
      let bound: PyDefault | undefined;
      if (argument && call) bound = this.defaultOf(call.scope, argument, depth + 1, call.self);
      else if (field(parameter, 'value')) bound = this.defaultOf(method.scope, field(parameter, 'value'), depth + 1);
      if (!bound) return;
      params.set(name, bound);
    }
    if (args.some(arg => arg.type === 'keyword_argument' && !used.has(nameOf(arg)))) return;
    const body = statements(method.node).filter(statement => !(statement.type === 'expression_statement' && children(statement)[0]?.type === 'string'));
    if (body.length !== 1 || body[0].type !== 'return_statement') return;
    const value = this.defaultOf(method.scope, children(body[0])[0], depth + 1, { cls, receiver, name: parameters[0].text, params, level });
    return value && { ...value, env: true };
  }

  private defaultCall(scope: Scope, node: PyNode, depth: number, self?: SettingsSelf): PyDefault | undefined {
    const fn = callee(node);
    const args = argumentsOf(node);
    if (args.some(arg => arg.type.endsWith('_splat'))) return;
    const name = fn && this.modules.external(ref(scope, fn));
    if (name === 'os.getenv' || name === 'os.environ.get') {
      const key = this.defaultOf(scope, positional(node), depth + 1, self);
      if (typeof key?.value !== 'string' || args.length > 2) return;
      const found = this.envValue(key.value);
      if (!found || found.value !== null) return found;
      const fallback = positional(node, 1) ?? keyword(node, 'default');
      const value = fallback ? this.defaultOf(scope, fallback, depth + 1, self) : { value: null, env: false };
      return value && { ...value, env: true };
    }
    if (fn?.type === 'identifier' && fn.text === 'bool' && !this.value(ref(scope, fn)) && args.length === 1) {
      const inner = this.defaultOf(scope, args[0], depth + 1, self);
      return inner && { ...inner, value: truthy(inner.value) };
    }
    // An Enum looked up by value: `Environment(os.getenv("APP_ENV", Environment.development))`.
    if (fn?.type === 'identifier' && args.length === 1 && args[0].type !== 'keyword_argument') {
      const cls = this.value(ref(scope, fn));
      if (cls?.node.type === 'class_definition' && this.enumClass(cls)) {
        const inner = this.defaultOf(scope, args[0], depth + 1, self);
        const member = inner && this.enumMember(cls, inner.value, depth);
        return inner && member !== undefined ? { ...inner, value: member } : undefined;
      }
    }
    if (fn?.type !== 'attribute') return;
    const method = field(fn, 'attribute')?.text ?? '';
    const object = field(fn, 'object');
    if (['lower', 'upper', 'strip'].includes(method) && !args.length) {
      const inner = this.defaultOf(scope, object, depth + 1, self);
      if (typeof inner?.value !== 'string') return;
      return { ...inner, value: method === 'lower' ? inner.value.toLowerCase() : method === 'upper' ? inner.value.toUpperCase() : inner.value.trim() };
    }
    // A settings method: `settings.is_development()`, `self.is_environment({...})` inside another one.
    let target: { cls: Ref; receiver: Ref } | undefined;
    const base = unwrap(object);
    if (self && base?.type === 'identifier' && base.text === self.name) target = self;
    else {
      const resolved = this.value(ref(scope, fn));
      target = resolved?.node.type === 'attribute' ? this.settingsTarget(resolved) : undefined;
    }
    if (!target || this.environmentWritten() || this.settingsRewritten(target.cls)) return;
    const member = this.settingsMember(target.cls, target.receiver, method);
    if (member?.node.type !== 'function_definition' || member.node.parent?.type === 'decorated_definition') return;
    const level = target === self ? (self.level ?? 1) + 1 : 1;
    return this.methodValue(target.cls, target.receiver, member, depth, { scope, node, self }, level);
  }

  // A condition decided at the default config, read only when it depends on the environment or settings.
  private decide(scope: Scope, condition: PyNode | undefined): { value: boolean; text: string; at: Site } | undefined {
    const found = this.defaultOf(scope, condition);
    if (!found?.env || !condition) return;
    return { value: truthy(found.value), text: condition.text.replace(/\s+/g, ' ') + (found.from ? `; ${found.from}` : ''), at: site(ref(scope, condition)) };
  }

  private path(value: Ref | undefined, issues: BackendIssue[], notes: string[], kind: string) {
    if (!value) return '';
    const text = this.pathText(value, issues, notes, kind);
    if (text !== undefined) return text;
    this.issue(issues, kind + ' unresolved', value);
    return '/<?>';
  }

  // The settings attribute whose default a path read with path() took, from the notes that read added.
  private settingsPrefix(notes: string[], from: number, at: Ref): Override | undefined {
    const name = notes.slice(from).map(note => /^# assumes default (.+?)="/.exec(note)?.[1]).find(Boolean);
    return name ? { name, issue: { ...site(at), reason: `prefix from ${name} may be overridden by environment` } } : undefined;
  }

  // A path string: a literal, a name bound to one, a settings attribute default, or an f-string of literals and names.
  private pathText(value: Ref, issues: BackendIssue[], notes: string[], kind: string, nested = false): string | undefined {
    const resolved = this.value(value);
    const literal = stringLiteral(resolved?.node);
    if (literal !== undefined) return literal.includes('\\') ? undefined : literal;
    // Inside an f-string a settings default is not assumed: an env override would move the whole path while the
    // override partial stays on the answers indexed under the default.
    if (resolved?.node.type === 'attribute' && !nested) {
      const member = this.settingsProperty(resolved, field(resolved.node, 'attribute')?.text ?? '', issues);
      const fallback = stringLiteral(member && this.settingsDefault(member)?.node);
      if (member && fallback !== undefined && !fallback.includes('\\')) {
        const at = site(member);
        notes.push(`# assumes default ${resolved.node.text}=${JSON.stringify(fallback)} (${at.file}:${at.line}; env may override)`);
        return fallback;
      }
    }
    if (resolved?.node.type === 'string' && !nested) return this.formattedPath(resolved, issues, notes, kind);
  }

  // f"/api/{VERSION}", f"{settings.api_prefix}/static": literal parts and interpolations in order. An interpolation that cannot be
  // resolved stands for unknown whole segments ('<?>') only between slashes; anywhere else the whole path is unknown.
  private formattedPath(string: Ref, issues: BackendIssue[], notes: string[], kind: string) {
    const parts = children(string.node);
    if (!/^[fF]['"]{1,3}$/.test(parts[0]?.text ?? '') || parts.at(-1)?.type !== 'string_end') return;
    const found: string[] = [];
    const unresolved: BackendIssue[] = [];
    let text = '';
    for (let i = 1; i < parts.length - 1; i++) {
      const part = parts[i];
      if (part.type === 'string_content' && !part.namedChildCount) {
        text += part.text;
        continue;
      }
      if (part.type !== 'interpolation' || part.childCount !== 3 || part.namedChildCount !== 1) return;
      const expression = children(part)[0];
      const resolved = this.pathText(ref(string.scope, expression), issues, found, kind, true);
      if (resolved !== undefined) {
        text += resolved;
        continue;
      }
      const next = parts[i + 1];
      const after = next.type === 'string_end' || next.type === 'string_content' && next.text.startsWith('/');
      if (!after || text && !text.endsWith('/')) return;
      text += text ? '<?>' : '/<?>';
      this.issue(unresolved, kind + ' unresolved', ref(string.scope, expression));
    }
    notes.push(...found);
    issues.push(...unresolved);
    return text;
  }

  private dependencies(call: Ref, scope: Dependency['scope'], issues: BackendIssue[]) {
    const node = keyword(call.node, 'dependencies');
    return dependencyList(this.modules, node && ref(call.scope, node), scope, (reason, at) => issues.push({ ...at, reason }));
  }

  private middleware(binding: Ref, name: PyNode | undefined, args: PyNode[], via: string, conditional: boolean, router: Router) {
    const target = name && this.modules.resolve(ref(binding.scope, name));
    if (!name || !target || 'module' in target || 'node' in target && !['class_definition', 'function_definition'].includes(target.node.type)) {
      this.issue(router.issues, 'middleware callable unresolved', binding);
      return;
    }
    const at = 'node' in target ? site(target) : undefined;
    const call = args.length ? '(' + args.map(arg => arg.text.replace(/\s*\r?\n\s*/g, ' ')).join(', ') + ')' : undefined;
    // A loop target shows the element it is bound to in this iteration.
    const element = name.type === 'identifier' && this.loops.has(binding.scope) ? binding.scope.args?.get(name.text) : undefined;
    const layerName = element?.node.text ?? name.text;
    const cond = this.layerGuards(router, layerName, conditional);
    if (cond === 'off') return;
    const layer: BackendLayer = { ...site(binding), kind: 'middleware', name: layerName, call, scope: 'app', via: [via],
      def: at && [at.file, at.line], flags: cond ? ['cond'] : undefined };
    if (via === 'middleware=') router.middleware.push(layer);
    else router.middleware.unshift(layer);
  }

  // Whether a middleware registration is conditional, after the guards decided at the default config: 'off' when one
  // keeps it out there (named by a partial), unflagged when only guards that run it there enclose it (each a partial).
  private layerGuards(router: Router, name: string, conditional: boolean): boolean | 'off' {
    const off = this.decided.find(decision => !decision.runs);
    if (off) {
      router.issues.push({ ...off.at, reason: `layer ${name} off at default config; enabled when ${off.text}` });
      return 'off';
    }
    if (!conditional || this.undecided || !this.decided.length) return conditional;
    for (const decision of this.decided) {
      router.issues.push({ ...decision.at, reason: `layer ${name} on at default config (${decision.text}); env or settings may change it` });
    }
    return false;
  }

  // Whether the guards decided at the default config explain why a registration is conditional.
  private decidedRegistration(conditional: boolean) {
    return conditional && (this.decided.some(decision => !decision.runs) || !this.undecided && this.decided.length > 0);
  }

  private constructorOptions(router: Router) {
    const { binding } = router;
    const middleware = keyword(binding.node, 'middleware');
    if (middleware) {
      const value = this.value(ref(binding.scope, middleware));
      const entries = value?.node.type === 'call' ? this.returnedList(value) :
        value && ['list', 'tuple', 'none'].includes(value.node.type) ? children(value.node).map(node => ref(value.scope, node)) : undefined;
      if (!entries) this.issue(router.issues, 'middleware list unresolved', binding);
      else for (const entry of entries) {
        const { node } = entry;
        if (!/^(?:starlette|fastapi)\.middleware\.Middleware$/.test(this.modules.constructorName(entry) ?? '')) {
          this.issue(router.issues, 'middleware entry unresolved', entry);
          continue;
        }
        const cls = positional(node) ?? keyword(node, 'cls');
        this.middleware(entry, cls, argumentsOf(node).filter(arg => arg.id !== cls?.id && nameOf(arg) !== 'cls'),
          'middleware=', false, router);
      }
    }
    for (const arg of argumentsOf(binding.node).filter(arg => arg.type.endsWith('_splat'))) {
      const value = children(arg)[0];
      const resolved = this.value(value && ref(binding.scope, value));
      let dictionary = resolved?.node;
      if (resolved?.node.type === 'attribute') {
        const property = this.settingsProperty(resolved, field(resolved.node, 'attribute')?.text ?? '');
        const body = property && statements(property.node);
        dictionary = body?.length === 1 && body[0].type === 'return_statement' ? children(body[0])[0] : undefined;
      }
      // A proven literal dictionary of configuration-only options cannot bind wrappers.
      const harmless = new Set(['debug', 'docs_url', 'openapi_prefix', 'openapi_url', 'redoc_url', 'title', 'version',
        'description', 'root_path', 'root_path_in_servers', 'terms_of_service', 'contact', 'license_info', 'openapi_tags']);
      if (dictionary?.type !== 'dictionary' || !children(dictionary).every(entry =>
        entry.type === 'pair' && harmless.has(stringLiteral(field(entry, 'key')) ?? ''))) {
        this.issue(router.issues, 'constructor options spread unresolved', ref(binding.scope, arg));
      }
    }
    if (router.app && !router.starlette) router.docs = this.docsPaths(binding);
    const routes = keyword(binding.node, 'routes');
    if (routes) this.constructorRoutes(router, ref(binding.scope, routes));
    if (keyword(binding.node, 'route_class')) this.issue(router.issues, 'custom route class unresolved', binding);
  }

  // FastAPI.__init__ calls setup() (fastapi 0.79.1 applications.py:146 -> 213-264; 0.165.0 applications.py:1059 ->
  // 1150-1203), which adds GET/HEAD Starlette routes for openapi_url, docs_url (and swagger_ui_oauth2_redirect_url
  // under it) and redoc_url, the last two only when openapi_url is set, ahead of every route registered afterwards.
  // root_path / openapi_prefix only change the URLs inside the pages, not these route paths. A value that is not a
  // literal string or None (or a `**options` spread that may set one) can be any path: '/{path:path}' then stands for
  // every GET/HEAD request to the app.
  private docsPaths(binding: Ref) {
    const unknown = argumentsOf(binding.node).some(arg => arg.type.endsWith('_splat'));
    const values = (name: string, fallback: string): (string | null)[] => {
      const node = keyword(binding.node, name);
      if (!node) return [fallback];
      const resolved = this.value(ref(binding.scope, node));
      const value = unwrap(resolved?.node);
      const branches = value?.type === 'conditional_expression' ? [children(value)[0], children(value)[2]] : [value];
      return branches.map(branch => {
        const literal = stringLiteral(unwrap(branch));
        if (literal !== undefined && !literal.includes('\\')) return literal || null;
        return unwrap(branch)?.type === 'none' ? null : '/{path:path}';
      });
    };
    const set = (values: (string | null)[]) => values.filter((value): value is string => value !== null);
    const openapi = set(values('openapi_url', '/openapi.json'));
    const docs = openapi.length ? set(values('docs_url', '/docs')) : [];
    const paths = [...openapi, ...docs, ...docs.length ? set(values('swagger_ui_oauth2_redirect_url', '/docs/oauth2-redirect')) : [],
      ...openapi.length ? set(values('redoc_url', '/redoc')) : []];
    if (unknown) paths.push('/openapi.json', '/docs', '/docs/oauth2-redirect', '/redoc', '/{path:path}');
    return [...new Set(paths)];
  }

  // `routes=[Route(...), Mount(...)]`: a list written inline, or a name bound to a list literal in the same scope that
  // nothing else reads or changes. Starlette and FastAPI keep these routes first, in list order (starlette
  // applications.py Starlette.__init__ -> Router(routes=routes); fastapi applications.py -> APIRouter(routes=routes)).
  private constructorRoutes(router: Router, value: Ref) {
    let list: Ref | undefined = value;
    if (value.node.type === 'identifier') {
      const bound = this.value(value);
      const assignment = bound?.node.parent;
      const left = assignment?.type === 'assignment' ? field(assignment, 'left') : undefined;
      let container: PyNode | null = value.node;
      while (container?.parent && container.type !== 'function_definition') container = container.parent;
      // Reads of the name; keyword names (`routes=`) and attribute names (`app.routes`) are not.
      const label = (node: PyNode) => node.parent && ['keyword_argument', 'attribute'].includes(node.parent.type) &&
        field(node.parent, node.parent.type === 'attribute' ? 'attribute' : 'name')?.id === node.id;
      const uses = (node: PyNode): number => node.type === 'identifier' ? Number(node.text === value.node.text && !label(node)) :
        node.children.reduce((total, child) => total + (child ? uses(child) : 0), 0);
      list = bound && bound.scope === value.scope && left?.type === 'identifier' && left.text === value.node.text &&
        container && uses(container) === 2 ? bound : undefined;
    }
    if (!list || !['list', 'tuple'].includes(list.node.type)) {
      this.issue(router.issues, 'constructor routes unresolved', router.binding);
      return;
    }
    for (const node of children(list.node)) {
      const entry = ref(list.scope, node);
      const name = node.type === 'call' ? this.modules.constructorName(entry) ?? '' : '';
      if (/^(?:starlette|fastapi)\.routing\.Mount$/.test(name) && !keyword(node, 'routes')) {
        this.mount(router, entry, positional(node) ?? keyword(node, 'path'), positional(node, 1) ?? keyword(node, 'app'), false, []);
      } else if (/^(?:starlette|fastapi)\.routing\.Route$/.test(name)) {
        this.register(router, entry, 'route', false);
      } else if (!/^(?:starlette|fastapi)\.routing\.WebSocketRoute$/.test(name)) {
        this.issue(router.issues, 'constructor route entry unresolved', entry);
      }
    }
  }

  // Records a mount at its place in the route order. The mounted app is indexed when it is a FastAPI/Starlette app
  // built in the project, or StaticFiles; anything else keeps a partial on every request under the mount path.
  private mount(router: Router, binding: Ref, path: PyNode | undefined, app: PyNode | undefined, conditional: boolean, issues: BackendIssue[]) {
    const notes: string[] = [];
    if (argumentsOf(binding.node).some(arg => arg.type.endsWith('_splat'))) this.issue(issues, 'mount arguments unresolved', binding);
    if (!path) this.issue(issues, 'mount path unresolved', binding);
    const raw = path ? this.path(ref(binding.scope, path), issues, notes, 'mount path') : '/<?>';
    const entry: Mount = { index: router.routes.length, path: raw.replace(/\/+$/, ''), binding, conditional, issues, notes,
      label: (app?.text ?? '<?>').replace(/\s+/g, ' ').slice(0, 60) };
    const assumed = notes.map(note => /^# assumes default (.+?)="/.exec(note)?.[1]).find(Boolean);
    if (assumed) entry.settings = assumed;
    if (this.gate) {
      const at = site(binding);
      entry.off = { ...this.gate.at, reason: `mount ${entry.label} (${at.file}:${at.line}) behind ${this.gate.text}, off at the default config` +
        (this.gate.env ? '; env may override' : '') };
    }
    const argument = app && ref(binding.scope, app);
    const value = this.value(argument);
    if (value?.node.type === 'call' && /^(?:starlette|fastapi)\.staticfiles\.StaticFiles$/.test(this.modules.constructorName(value) ?? '')) {
      entry.staticFiles = true;
      entry.label = 'StaticFiles';
    } else {
      const target = argument && !this.wrapped(argument) ? this.router(argument) : undefined;
      if (target?.app && target !== router) {
        entry.target = target;
        this.mounted.add(target);
      } else {
        // An app inside an ASGI wrapper (`CORSMiddleware(sub)`) is served through this mount, not on its own.
        const inner = argument && this.servedApp(argument);
        if (inner?.app && inner !== router) this.mounted.add(inner);
        this.issue(issues, 'mounted sub-application not indexed', binding);
      }
    }
    router.mounts.push(entry);
  }

  // A function whose only exit returns a list literal built in its own body: `return [Middleware(...)]`, or a local
  // assigned once from a literal at the top of the body and returned, optionally extended by top-level
  // `name.append(Middleware(...))`. Any other use of that local (a call argument, alias, closure, other mutation)
  // and any list bound outside the function, e.g. a module-level or imported list another helper may change, is
  // unresolved.
  private returnedList(call: Ref): Ref[] | undefined {
    const fn = callee(call.node);
    const target = this.value(fn && ref(call.scope, fn));
    if (target?.node.type !== 'function_definition' || this.activeFactories.has(identity(target))) return;
    const local = bindFunction(this.modules, target, call);
    const body = field(target.node, 'body');
    const top = body ? statements(body) : [];
    const last = top.at(-1);
    if (!local || !body || last?.type !== 'return_statement' || [...returns(body)].length !== 1) return;
    const value = unwrap(children(last)[0]);
    if (!value) return;
    if (['list', 'tuple'].includes(value.type)) return children(value).map(node => ref(local, node));
    if (value.type !== 'identifier' || local.args?.has(value.text)) return;
    const name = value.text;
    let literal: PyNode | undefined;
    const allowed = new Set([value.id]);
    const appended: PyNode[] = [];
    for (const statement of top.slice(0, -1)) {
      const node = statement.type === 'expression_statement' ? children(statement)[0] : undefined;
      const left = node?.type === 'assignment' ? field(node, 'left') : undefined;
      if (left?.type === 'identifier' && left.text === name) {
        const right = field(node!, 'right');
        if (literal || right?.type !== 'list') return;
        literal = right;
        allowed.add(left.id);
        continue;
      }
      const method = node?.type === 'call' ? callee(node) : undefined;
      const object = field(method, 'object');
      if (literal && object?.type === 'identifier' && object.text === name && field(method, 'attribute')?.text === 'append') {
        const args = argumentsOf(node!);
        const entry = args[0];
        if (args.length !== 1 || entry.type !== 'call' ||
            !/^(?:starlette|fastapi)\.middleware\.Middleware$/.test(this.modules.constructorName(ref(local, entry)) ?? '')) return;
        appended.push(entry);
        allowed.add(object.id);
      }
    }
    if (!literal) return;
    const used = (node: PyNode): boolean => children(node).some(child => {
      if (child.type === 'identifier' && child.text === name && !allowed.has(child.id)) {
        if (['keyword_argument', 'attribute'].includes(node.type) && field(node, node.type === 'attribute' ? 'attribute' : 'name')?.id === child.id) return false;
        return true;
      }
      return used(child);
    });
    if (used(target.node)) return;
    return [...children(literal), ...appended].map(node => ref(local, node));
  }

  // Runs a local helper such as `def init_routers(app_): app_.include_router(r)` or a parameterless helper that
  // registers on a module-level app. Returns false when the call is not such a helper or cannot be bound.
  private helper(binding: Ref, targets: Router[], conditional: boolean, main: boolean) {
    const fn = callee(binding.node);
    const target = this.value(fn && ref(binding.scope, fn));
    if (target?.node.type !== 'function_definition') return false;
    const key = identity(target);
    const local = bindFunction(this.modules, target, binding);
    const body = field(target.node, 'body');
    if (!body) return false;
    if (!local) {
      // *args/**kwargs cannot be bound. A helper that may still reach a router (e.g. a module-level app) is partial.
      const unbound = bindFunction(this.modules, target, binding, true);
      const cut = { hit: false };
      if (unbound && (this.registers(unbound, body, new Set(), cut, new Set([key])) || cut.hit)) {
        this.cutoff('FastAPI registration helper arguments unresolved', binding);
      }
      return false;
    }
    const cut = { hit: false };
    const registers = targets.length > 0 || this.registers(local, body, new Set(), cut, new Set([key]));
    if (this.activeHelpers.has(key) || this.activeFactories.has(key) || this.activeHelpers.size >= 8) {
      // Callers report routers passed as arguments. A helper reaching a module-level app is reported here.
      if (!targets.length && (registers || cut.hit)) this.cutoff('FastAPI registration helper depth exceeded', binding);
      return false;
    }
    if (!registers) {
      if (cut.hit) this.cutoff('FastAPI registration helper depth exceeded', binding);
      return false;
    }
    const callSite = identity(binding);
    if (this.evaluatedCalls.has(callSite)) return true;
    this.evaluatedCalls.add(callSite);
    this.activeHelpers.add(key);
    try {
      for (const dependency of this.modules.importsOf(local)) this.module(dependency);
      this.scan(local, body, conditional, main);
    } finally {
      this.activeHelpers.delete(key);
    }
    return true;
  }

  // Whether a helper body calls a method on a known router, directly or through other local helpers it calls.
  // Each call site binds its own arguments, so a helper called twice is searched once per call; a helper already on
  // the search path (recursion) is not searched again. Searches at most 64 calls. Sets cut.hit when the search stops
  // at that limit without an answer.
  private registers(scope: Scope, body: PyNode, seen: Set<string>, cut: { hit: boolean }, path: Set<string>): boolean {
    return [...executed(body)].some(node => {
      if (node.type !== 'call') return false;
      const fn = callee(node);
      const object = field(fn, 'object');
      if (object && this.router(ref(scope, object))) return true;
      const target = this.value(fn && ref(scope, fn));
      if (target?.node.type !== 'function_definition' || path.has(identity(target))) return false;
      const call = ref(scope, node);
      const visit = `${identity(target)}@${identity(call)}`;
      if (seen.has(visit)) return false;
      if (seen.size >= 64) {
        cut.hit = true;
        return false;
      }
      seen.add(visit);
      // Arguments that cannot be bound (*args/**kwargs) leave every parameter unknown.
      const local = bindFunction(this.modules, target, call) ?? bindFunction(this.modules, target, call, true);
      const inner = field(target.node, 'body');
      return !!local && !!inner && this.registers(local, inner, seen, cut, new Set(path).add(identity(target)));
    });
  }

  // Registrations inside an expression that is not run (a return value or a call argument) stay partial at the call:
  // a call that receives a router (at any depth of its arguments) reports it unless the whole callee chain is resolved
  // and registers nothing; another call that registers (e.g. on a module-level app) adds a global partial.
  private nested(scope: Scope, expression: PyNode, served = new Set<number>()) {
    for (const node of executed(expression)) {
      if (node.type !== 'call') continue;
      const call = ref(scope, node);
      const fn = callee(node);
      const object = field(fn, 'object');
      // A method call on a router registers on it even when it is the returned value, e.g. `return app.add_middleware(...)`.
      const receiver = object && this.router(ref(scope, object));
      if (receiver) {
        this.issue(receiver.issues, 'router passed to an unresolved call', call);
        continue;
      }
      if (served.has(node.id)) continue;
      const routers = this.passedRouters(scope, node);
      if (routers.length) {
        if (!this.inert(scope, node, new Set(), new Set())) {
          for (const router of new Set(routers)) this.issue(router.issues, 'router passed to an unresolved call', call);
        }
        continue;
      }
      const cut = { hit: false };
      if (this.registers(scope, node, new Set(), cut, new Set()) || cut.hit) {
        this.cutoff('FastAPI registration in unexecuted expression unresolved', call);
      }
    }
  }

  // Routers referenced anywhere in a call's arguments, e.g. `proxy(app)` or `proxy(wrap(app))`.
  private passedRouters(scope: Scope, call: PyNode): Router[] {
    return argumentsOf(call).flatMap(arg => {
      const value = arg.type === 'keyword_argument' ? field(arg, 'value') : arg;
      if (!value) return [];
      return [...executed(value)].flatMap(node => {
        if (!['identifier', 'attribute'].includes(node.type)) return [];
        const router = this.wrapped(ref(scope, node)) ?? this.router(ref(scope, node));
        return router ? [router] : [];
      });
    });
  }

  // Whether a call's local function, and every call in it that receives a router, is resolved and registers nothing.
  // Recursion back into a function on the path adds nothing new; the search stops (not inert) after 64 calls.
  private inert(scope: Scope, call: PyNode, seen: Set<string>, path: Set<string>): boolean {
    const fn = callee(call);
    const target = this.value(fn && ref(scope, fn));
    if (target?.node.type !== 'function_definition') return false;
    if (path.has(identity(target))) return true;
    if (seen.size >= 64) return false;
    seen.add(`${identity(target)}@${identity(ref(scope, call))}`);
    const local = bindFunction(this.modules, target, ref(scope, call));
    const body = field(target.node, 'body');
    if (!local || !body) return false;
    const next = new Set(path).add(identity(target));
    for (const node of executed(body)) {
      if (node.type !== 'call') continue;
      const object = field(callee(node), 'object');
      if (object && this.router(ref(local, object))) return false;
      if (this.passedRouters(local, node).length && !this.inert(local, node, seen, next)) return false;
    }
    const cut = { hit: false };
    return !this.registers(local, body, new Set(), cut, next) && !cut.hit;
  }

  private router(value: Ref | undefined): Router | undefined {
    if (value?.node.type === 'identifier') {
      const bindings = this.bindings.get(this.binder(value));
      if (bindings?.has(value.node.text)) return bindings.get(value.node.text);
    }
    const resolved = this.value(value);
    if (resolved?.node.type !== 'call') return;
    const key = identity(resolved);
    const existing = this.routers.get(key);
    if (existing) return existing;
    const fn = callee(resolved.node);
    const target = this.value(fn && ref(resolved.scope, fn));
    if (target && ['function_definition', 'lambda'].includes(target.node.type)) {
      const factory = identity(target);
      if (this.activeFactories.has(factory) || this.activeFactories.size >= 8) {
        this.cutoff('FastAPI app factory depth exceeded', resolved);
        return;
      }
      const local = bindFunction(this.modules, target, resolved);
      if (!local) return;
      const bodyNode = field(target.node, 'body') ?? target.node;
      const body = statements(bodyNode);
      const last = body.at(-1);
      const returned = target.node.type === 'lambda' ? bodyNode :
        last?.type === 'return_statement' ? children(last)[0] : undefined;
      const branches = target.node.type === 'lambda' ? [] : [...returns(bodyNode)].filter(node => node.id !== last?.id || !returned);
      if (!returned && !branches.length) return;
      this.activeFactories.add(factory);
      this.calledFactories.add(factory);
      try {
        const returnedValue = returned && ref(local, returned);
        const result = this.router(returnedValue);
        if (!result && !branches.length && returned?.type === 'identifier' &&
            !body.some(statement => children(statement)[0]?.type === 'assignment')) return;
        if (result) this.routers.set(key, result);
        if (target.node.type !== 'lambda' && !this.evaluatedCalls.has(key)) {
          this.evaluatedCalls.add(key);
          this.factoryScopes.add(local);
          for (const dependency of this.modules.importsOf(local)) this.module(dependency);
          const gate = this.gate;
          const decided = this.decided;
          const undecided = this.undecided;
          this.gate = undefined;
          this.decided = [];
          this.undecided = false;
          try {
            this.scan(local, bodyNode, false);
          } finally {
            this.gate = gate;
            this.decided = decided;
            this.undecided = undecided;
          }
        }
        const app = returnedValue && this.servedApp(returnedValue);
        if (branches.length) {
          const candidates = branches.flatMap(branch => {
            const value = children(branch)[0];
            const candidate = value && this.servedApp(ref(local, value));
            return candidate?.app ? [candidate] : [];
          });
          if (app?.app) candidates.push(app);
          for (const candidate of new Set(candidates)) this.issue(candidate.issues, 'conditional factory return unresolved', resolved);
          this.routers.delete(key);
          return;
        }
        if (app) {
          if (returnedValue && this.wrapped(returnedValue)) this.wrappedCalls.set(key, app);
          this.routers.set(key, app);
          if (app.app && target.node.type === 'function_definition' && !argumentsOf(resolved.node).length) {
            if (!this.factoryCalls.has(factory)) this.factoryCalls.set(factory, new Set());
            this.factoryCalls.get(factory)!.add(app);
          }
        }
        return app;
      } finally {
        this.activeFactories.delete(factory);
      }
    }
    const name = this.modules.constructorName(resolved);
    if (!name || !appConstructor.test(name) && !routerConstructor.test(name)) return;
    const issues: BackendIssue[] = [];
    const notes: string[] = [];
    const app = appConstructor.test(name);
    const node = keyword(resolved.node, 'prefix');
    const prefix = this.path(node && ref(resolved.scope, node), issues, notes, 'prefix');
    const router: Router = { app, starlette: name.startsWith('starlette.'), binding: resolved, prefix,
      override: this.settingsPrefix(notes, 0, resolved),
      dependencies: this.dependencies(resolved, app ? 'app' : 'router', issues), routes: [], mounts: [], middleware: [], issues, notes, docs: [] };
    this.routers.set(key, router);
    // The constructor's own routes belong to the router wherever it is first read, not to the caller's gate.
    const gate = this.gate;
    const decided = this.decided;
    const undecided = this.undecided;
    this.gate = undefined;
    this.decided = [];
    this.undecided = false;
    try {
      this.constructorOptions(router);
    } finally {
      this.gate = gate;
      this.decided = decided;
      this.undecided = undecided;
    }
    return router;
  }

  private register(router: Router, binding: Ref, operation: string, conditional: boolean, handler?: Ref, decorators?: PyNode[]) {
    const { node, scope } = binding;
    const registrationIssues: BackendIssue[] = [];
    if (routeOperations.has(operation) || ['include_router', 'add_middleware', 'middleware', 'mount'].includes(operation)) {
      const files = this.registrationFiles.get(router) ?? new Set<string>();
      if (!files.has(scope.module.file) && files.size === 1) {
        this.issue(router.issues, 'registration order across modules unresolved', binding);
      }
      files.add(scope.module.file);
      this.registrationFiles.set(router, files);
    }
    if (conditional) this.issue(registrationIssues, 'conditional registration', binding);
    if (operation === 'include_router') {
      const receiver = positional(node) ?? keyword(node, 'router');
      const included = receiver && this.router(ref(scope, receiver));
      if (!included || included === router || included.app) {
        this.issue(router.issues, 'included router unresolved', binding);
        return;
      }
      const prefix = keyword(node, 'prefix');
      const issues: BackendIssue[] = [...registrationIssues, ...included.issues];
      const notes: string[] = [...included.notes];
      const path = this.path(prefix && ref(scope, prefix), issues, notes, 'prefix');
      const override = this.settingsPrefix(notes, included.notes.length, binding);
      const dependencies = this.dependencies(binding, 'router', issues);
      if (argumentsOf(node).some(arg => arg.type.endsWith('_splat'))) this.issue(issues, 'include_router arguments unresolved', binding);
      for (const route of included.routes) router.routes.push({
        ...route, path: router.prefix + path + route.path, conditional: conditional || route.conditional,
        ...looseRoute(router, override ? '\0' : path, route.loose ?? route.path, [override, ...route.overrides ?? []]),
        dependencies: [...route.inject ? [...router.dependencies, ...dependencies, ...route.dependencies] : []],
        issues: [...issues, ...route.issues], notes: [...notes, ...route.notes]
      });
      if (!included.routes.length) router.issues.push(...issues);
      return;
    }
    if (operation === 'mount' && router.app) {
      this.mount(router, binding, positional(node) ?? keyword(node, 'path'), positional(node, 1) ?? keyword(node, 'app'), conditional, registrationIssues);
      return;
    }
    if (operation === 'mount' || ['add_middleware', 'middleware'].includes(operation) && !this.decidedRegistration(conditional)) {
      router.issues.push(...registrationIssues);
    }
    // APIRouter.mount: whether include_router keeps the mount depends on the fastapi version.
    if (operation === 'mount') return this.issue(router.issues, 'mounted sub-application not indexed', binding);
    if (operation === 'add_middleware') {
      const cls = positional(node) ?? keyword(node, 'middleware_class');
      this.middleware(binding, cls, argumentsOf(node).filter(arg => arg.id !== cls?.id && nameOf(arg) !== 'middleware_class'),
        'add_middleware', conditional, router);
      return;
    }
    if (operation === 'middleware' && handler) {
      const mode = stringLiteral(positional(node) ?? keyword(node, 'middleware_type'));
      if (decorators?.length) this.issue(router.issues, 'middleware decorator unresolved', ref(handler.scope, decorators[0]));
      if (mode !== 'http') this.issue(router.issues, 'middleware type unresolved', binding);
      else {
        const cond = this.layerGuards(router, nameOf(handler.node), conditional);
        if (cond !== 'off') router.middleware.unshift({ ...site(binding), kind: 'middleware', name: nameOf(handler.node), scope: 'app',
          via: ['middleware("http"); BaseHTTPMiddleware'], def: [site(handler).file, site(handler).line],
          flags: cond ? ['cond'] : undefined });
      }
      return;
    }
    if (inert.has(operation)) return;
    if (operation === 'frontend' && this.frontend) {
      // FastAPI matches frontend routes only after every normal route missed, and adds no
      // middleware or dependencies to normal routes (fastapi 0.138.0 routing.py APIRouter.frontend
      // appends to _low_priority_routes, matched by _match_low_priority after self.routes).
      const at = site(binding);
      const note = `# not shown: frontend static fallback (${at.file}:${at.line})`;
      if (!router.notes.includes(note)) router.notes.push(note);
      return;
    }
    if (!routeOperations.has(operation)) {
      this.issue(router.issues, `unrecognized app call ${callee(node)?.text ?? operation}`, binding);
      return;
    }
    const endpoint = positional(node, 1) ?? keyword(node, 'endpoint');
    handler ??= this.value(endpoint && ref(scope, endpoint));
    if (handler?.node.type !== 'function_definition') {
      this.issue(router.issues, 'route handler unresolved', binding);
      return;
    }
    const issues = registrationIssues;
    const unknownDecorators = decorators ?? children(handler.node.parent ?? undefined)
      .filter(node => node.type === 'decorator' && !this.routeDecorators.has(identity(ref(handler.scope, node))));
    for (const decorator of unknownDecorators) {
      const expression = children(decorator)[0];
      const name = (callee(expression) ?? expression)?.text.replace(/\s+/g, ' ') ?? decorator.text;
      this.issue(issues, `endpoint decorator ${name} not resolved`, ref(handler.scope, decorator));
    }
    const notes: string[] = [];
    if (argumentsOf(node).some(arg => arg.type.endsWith('_splat'))) this.issue(issues, 'route arguments unresolved', binding);
    const path = positional(node) ?? keyword(node, 'path');
    if (!path) this.issue(issues, 'route path unresolved', binding);
    const raw = path ? this.path(ref(scope, path), issues, notes, 'route path') : '/<?>';
    const supplied = keyword(node, 'methods');
    const list = supplied && this.value(ref(scope, supplied));
    const methods = httpMethods.includes(operation) ? [operation.toUpperCase()] : !supplied || list?.node.type === 'none' ? ['GET'] :
      list && ['list', 'tuple', 'set'].includes(list.node.type) ? children(list.node).map(entry => stringLiteral(this.value(ref(list.scope, entry))?.node)?.toUpperCase()) : [undefined];
    if (methods.some(method => !method)) this.issue(issues, 'route methods unresolved', binding);
    const inject = !router.starlette && !['route', 'add_route'].includes(operation);
    if (!inject && methods.includes('GET') && !methods.includes('HEAD')) methods.push('HEAD');
    router.routes.push({ path: router.prefix + raw, ...looseRoute(router, '', raw, []), methods: methods.map(method => method ?? '*'), handler, binding,
      dependencies: inject ? [...router.dependencies, ...this.dependencies(binding, 'route', issues)] : [], inject, opaqueHandler: !!unknownDecorators.length, conditional, issues, notes });
  }

  private mutation(binding: Ref, target: PyNode | undefined) {
    while (target && ['attribute', 'subscript'].includes(target.type)) {
      const receiver = field(target, 'object') ?? field(target, 'value');
      const router = receiver && this.router(ref(binding.scope, receiver));
      if (router) this.issue(router.issues, `router mutation unresolved: ${target.text}`, binding);
      target = receiver;
    }
  }

  private scan(scope: Scope, container: PyNode, conditional: boolean, main = false) {
    const outer = this.gate;
    const decided = this.decided;
    const undecided = this.undecided;
    try {
      this.scanStatements(scope, container, conditional, main);
    } finally {
      this.gate = outer;
      this.decided = decided;
      this.undecided = undecided;
    }
  }

  // A settings flag condition that holds the statements of a branch out at the default config.
  private gateOf(scope: Scope, condition: PyNode | undefined, taken: boolean): Gate | undefined {
    const evaluated = this.condition(scope, condition);
    if (!evaluated || evaluated.value !== taken) return;
    // The condition the gated statements need, which is false at the default config.
    const text = (evaluated.negate !== taken ? 'not ' : '') + evaluated.flag;
    return { at: site(ref(scope, condition!)), text, env: evaluated.env };
  }

  private scanStatements(scope: Scope, container: PyNode, conditional: boolean, main: boolean) {
    let returned = false;
    for (const entry of statements(container)) {
      // Statements after one that may return (an early return in a helper or factory) run only on some paths.
      if (returned) {
        conditional = true;
        this.undecided = true;
      }
      returned ||= !returns(entry).next().done;
      if (entry.type === 'decorated_definition') {
        const handler = definition(entry);
        const unknown: PyNode[] = [];
        for (const decorator of children(entry).filter(node => node.type === 'decorator').reverse()) {
          const node = children(decorator)[0];
          const call = node?.type === 'call' && ref(scope, node);
          if (call && this.operation(call, conditional, ref(scope, handler), unknown)) {
            this.routeDecorators.add(identity(ref(scope, decorator)));
          } else unknown.push(decorator);
        }
      } else if (entry.type === 'expression_statement') {
        const node = children(entry)[0];
        if (node && ['assignment', 'augmented_assignment'].includes(node.type)) {
          const left = field(node, 'left');
          this.mutation(ref(scope, node), left);
          const value = field(node, 'right');
          if (value && node.type === 'assignment') this.assignment(scope, left, value, conditional);
        } else if (node?.type === 'call') {
          const binding = ref(scope, node);
          if (main && this.modules.constructorName(binding) === 'uvicorn.run') this.launches.push(binding);
          else this.operation(binding, conditional, undefined, undefined, main);
        }
      } else if (entry.type === 'return_statement') {
        // Calls in a return expression are not run: their registrations would be ordered before the statements above.
        const value = children(entry)[0];
        const local = (call: PyNode) => {
          const fn = callee(call);
          return this.value(fn && ref(scope, fn))?.node.type === 'function_definition';
        };
        if (value) this.nested(scope, value, this.factoryScopes.has(scope) ? servedSpine(value, local) : undefined);
      } else if (entry.type === 'for_statement' && this.unroll(scope, entry, conditional, main)) {
        continue;
      } else if (!['function_definition', 'class_definition'].includes(entry.type)) {
        if (entry.type === 'for_statement') {
          // A loop that is not unrolled runs its body an unknown number of times with unknown targets.
          // Calls of inert router methods (exception handlers, events) add nothing a chain shows.
          const cut = { hit: false };
          const registering = [...executed(entry)].some(node => {
            if (node.type !== 'call') return false;
            const fn = callee(node);
            const object = field(fn, 'object');
            if (object && this.router(ref(scope, object))) return !inert.has(field(fn, 'attribute')?.text ?? '');
            return this.registers(scope, node, new Set(), cut, new Set());
          });
          if (registering || cut.hit) {
            this.cutoff('FastAPI loop registration unresolved', ref(scope, entry));
          }
        }
        const mainGuard = entry.type === 'if_statement' &&
          /^(?:__name__\s*==\s*['"]__main__['"]|['"]__main__['"]\s*==\s*__name__)$/.test(field(entry, 'condition')?.text ?? '');
        const primary = field(entry, 'consequence');
        const gated = entry.type === 'if_statement' && !mainGuard;
        // `if <flag>:` whose flag is off at the default config: its body does not run there.
        const off = gated ? this.gateOf(scope, field(entry, 'condition'), false) : undefined;
        // Middleware under a condition decided at the default config is kept or left out (see Decision).
        const decision = gated ? this.decide(scope, field(entry, 'condition')) : undefined;
        const guarded = (runs: boolean, text: string, scan: () => void) => {
          const decided = this.decided;
          const undecided = this.undecided;
          if (decision) this.decided = [...decided, { at: decision.at, text, runs }];
          else this.undecided = true;
          try {
            scan();
          } finally {
            this.decided = decided;
            this.undecided = undecided;
          }
        };
        for (const child of children(entry)) {
          if (child.type === 'block') {
            const outer = this.gate;
            if (child.id === primary?.id && off) this.gate ??= off;
            try {
              guarded(!!decision?.value, decision?.text ?? '', () => this.scan(scope, child, true, mainGuard && child.id === primary?.id));
            } finally {
              this.gate = outer;
            }
          } else {
            // An elif also needs its own condition, which stays undecided.
            guarded(!decision?.value, `not (${decision?.text})`, () => {
              if (child.type !== 'else_clause') this.undecided = true;
              for (const block of children(child).filter(node => node.type === 'block')) this.scan(scope, block, true);
            });
          }
        }
        // `if not <flag>: return` whose flag is off at the default config: what follows does not run there.
        const body = primary ? statements(primary) : [];
        if (gated && body.length === 1 && body[0].type === 'return_statement' && !children(entry).some(child => /^(?:elif|else)_clause$/.test(child.type))) {
          this.gate ??= this.gateOf(scope, field(entry, 'condition'), true);
        }
      }
    }
  }

  // The scope that holds the registration binding of a name read in an unrolled loop body.
  private binder({ scope, node }: Ref) {
    while (this.loops.has(scope) && scope.parent && !scope.args?.has(node.text) && !scope.locals.has(node.text) &&
        !this.bindings.get(scope)?.has(node.text)) scope = scope.parent;
    return scope;
  }

  // A list, tuple or dictionary literal a loop iterates: written inline, or a name bound once to it earlier in the same
  // scope whose every other use reads it (len(), `in`, f-strings, comprehension or loop iterables, .keys()/.values()/
  // .items()). Any other use (mutation, alias, call argument, attribute store, del, global) may change the elements.
  private literal(scope: Scope, loop: PyNode, source: PyNode): Ref | undefined {
    if (source.type !== 'identifier') return ref(scope, source);
    const name = source.text;
    const bound = !scope.args?.has(name) ? scope.locals.get(name) : undefined;
    const assignment = bound?.node.parent;
    const left = assignment?.type === 'assignment' ? field(assignment, 'left') : undefined;
    if (!bound || bound.scope !== scope || left?.type !== 'identifier' || bound.node.startIndex > loop.startIndex) return;
    let container: PyNode = loop;
    while (container.parent && container.type !== 'function_definition') container = container.parent;
    const read = (node: PyNode) => {
      const parent = node.parent;
      if (!parent || node.id === left.id || node.id === source.id) return true;
      if (parent.type === 'attribute' && field(parent, 'attribute')?.id === node.id) return true;
      if (parent.type === 'keyword_argument' && field(parent, 'name')?.id === node.id) return true;
      if (parent.type === 'attribute' && /^(?:keys|values|items)$/.test(field(parent, 'attribute')?.text ?? '') &&
          parent.parent?.type === 'call' && !argumentsOf(parent.parent).length) return true;
      if (parent.type === 'argument_list' && parent.parent?.type === 'call' && callee(parent.parent)?.text === 'len' &&
          argumentsOf(parent.parent).length === 1) return true;
      if (parent.type === 'comparison_operator' && parent.children.some(child => child && /^(?:in|not in)$/.test(child.type))) return true;
      if (parent.type === 'interpolation') return true;
      return ['for_in_clause', 'for_statement'].includes(parent.type) && field(parent, 'right')?.id === node.id;
    };
    const escapes = (node: PyNode): boolean => node.type === 'identifier' ? node.text === name && !read(node) :
      node.children.some(child => !!child && escapes(child));
    return escapes(container) ? undefined : bound;
  }

  // Runs a `for` loop over a literal collection once per element (at most 64) in source order, with the loop targets
  // bound to the element, its key or value, or the parts of a tuple element, so its registrations are ordered like
  // straight-line code. Only straight-line bodies are unrolled: expression statements, assignments to new plain names
  // read after they are assigned, assert and pass. Returns false (the caller keeps the loop partial) otherwise.
  private unroll(scope: Scope, loop: PyNode, conditional: boolean, main: boolean) {
    const left = field(loop, 'left');
    const right = unwrap(field(loop, 'right'));
    const body = field(loop, 'body');
    if (!left || !right || !body || loop.text.startsWith('async') || children(loop).some(child => child.type === 'else_clause')) return false;
    const targets = left.type === 'identifier' ? [left] :
      ['pattern_list', 'tuple_pattern', 'list_pattern'].includes(left.type) ? children(left) : [];
    if (!targets.length || targets.some(target => target.type !== 'identifier')) return false;
    const names = targets.map(target => target.text);
    // The body: straight-line statements; names it assigns are new and assigned before they are read (a read before
    // the assignment would see the previous iteration's value).
    const pending = new Set<string>();
    for (const statement of statements(body)) {
      if (['pass_statement', 'assert_statement'].includes(statement.type)) continue;
      if (statement.type !== 'expression_statement' || children(statement).length !== 1) return false;
      const node = children(statement)[0];
      if (node.type === 'augmented_assignment' || [...executed(node)].some(inner => inner.type === 'named_expression')) return false;
      if (node.type === 'assignment') {
        const target = field(node, 'left');
        const value = field(node, 'right');
        if (target?.type !== 'identifier' || !value || value.type === 'assignment' || names.includes(target.text) ||
            pending.has(target.text)) return false;
        pending.add(target.text);
      }
    }
    // A method call on a loop target or body name (`deps.append(...)`) can change what each iteration registers, and a
    // call in an assert runs too: only read-only checks are accepted.
    const local = new Set([...names, ...pending]);
    const readOnly = /^(?:isinstance|issubclass|len|hasattr|callable|startswith|endswith|lower|upper|strip)$/;
    for (const statement of statements(body)) {
      for (const inner of executed(statement)) {
        if (inner.type === 'identifier' && local.has(inner.text) && inner.parent?.type === 'attribute' &&
            field(inner.parent, 'object')?.id === inner.id && inner.parent.parent?.type === 'call' &&
            callee(inner.parent.parent)?.id === inner.parent.id) return false;
        if (statement.type === 'assert_statement' && inner.type === 'call') {
          const fn = callee(inner);
          const label = fn?.type === 'attribute' ? field(fn, 'attribute')?.text : fn?.text;
          if (!readOnly.test(label ?? '')) return false;
        }
      }
    }
    const assigned = new Set<string>();
    const early = (node: PyNode): boolean => node.type === 'identifier' ? pending.has(node.text) && !assigned.has(node.text) :
      node.children.some(child => !!child && early(child));
    for (const statement of statements(body)) {
      const node = children(statement)[0];
      const target = node?.type === 'assignment' ? field(node, 'left') : undefined;
      const read = target ? field(node!, 'right') : statement;
      if (read && early(read)) return false;
      if (target) assigned.add(target.text);
    }
    // The iterable and the values each iteration binds.
    let mode: string | undefined;
    let source = right;
    if (right.type === 'call') {
      const fn = callee(right);
      mode = field(fn, 'attribute')?.text;
      const object = unwrap(field(fn, 'object'));
      if (fn?.type !== 'attribute' || !/^(?:keys|values|items)$/.test(mode ?? '') || argumentsOf(right).length || !object) return false;
      source = object;
    }
    const literal = this.literal(scope, loop, source);
    if (!literal) return false;
    const elements = children(literal.node);
    let items: Ref[][];
    if (['list', 'tuple'].includes(literal.node.type) && !mode) {
      if (elements.some(element => element.type.endsWith('splat'))) return false;
      items = elements.map(element => [ref(literal.scope, element)]);
    } else if (literal.node.type === 'dictionary') {
      // Keys that may compare equal collapse into one entry: only distinct string literal keys are unrolled.
      const keys = elements.map(element => element.type === 'pair' ? stringLiteral(field(element, 'key')) : undefined);
      if (keys.some(key => key === undefined || key.includes('\\')) || new Set(keys).size !== keys.length) return false;
      items = elements.map(pair => {
        const [key, value] = [field(pair, 'key'), field(pair, 'value')].map(node => node && ref(literal.scope, node));
        return !key || !value ? [] : mode === 'items' ? [key, value] : mode === 'values' ? [value] : [key];
      });
      if (items.some(item => !item.length)) return false;
    } else return false;
    if (items.length > 64) return false;
    const bindings: Map<string, Ref>[] = [];
    for (const item of items) {
      let parts = item;
      if (names.length > 1 && item.length === 1) {
        const node = unwrap(item[0].node);
        if (!node || !['tuple', 'list'].includes(node.type) || children(node).some(part => part.type.endsWith('splat'))) return false;
        parts = children(node).map(part => ref(item[0].scope, part));
      }
      if (parts.length !== names.length) return false;
      bindings.push(new Map(names.map((name, index) => [name, parts[index]])));
    }
    bindings.forEach((args, index) => {
      const iteration = this.modules.scope(scope.module, body, `${scope.key}#for${loop.startIndex}[${index}]`, scope, args);
      this.loops.add(iteration);
      this.scan(iteration, body, conditional, main);
    });
    // After the loop the targets and body names hold the last iteration's values: later reads stay unresolved.
    if (!this.bindings.has(scope)) this.bindings.set(scope, new Map());
    for (const name of [...names, ...pending]) {
      this.bindings.get(scope)?.set(name, undefined);
      this.wrappedBindings.get(scope)?.delete(name);
    }
    return true;
  }

  private appArguments(binding: Ref, depth = 0): Router[] {
    return argumentsOf(binding.node).flatMap(arg => {
      const value = arg.type === 'keyword_argument' ? field(arg, 'value') : arg;
      if (!value) return [];
      const argument = ref(binding.scope, value);
      const target = this.wrapped(argument) ?? this.router(argument);
      if (target) return [target];
      const inner = this.value(argument) ?? argument;
      if (inner.node.type !== 'call') return [];
      if (depth >= 12) {
        this.cutoff('FastAPI wrapper argument depth exceeded', argument);
        return [];
      }
      const wrapper = this.wrapperArgument(inner, depth + 1);
      return wrapper ? [wrapper] : [];
    });
  }

  private wrapped(value: Ref) {
    const bound = value.node.type === 'identifier' && this.wrappedBindings.get(this.binder(value))?.get(value.node.text);
    if (bound) return bound;
    const object = field(value.node, 'object');
    const receiver = object && this.modules.resolve(ref(value.scope, object));
    if (receiver && 'module' in receiver) {
      const wrapped = this.wrappedBindings.get(receiver.module)?.get(field(value.node, 'attribute')?.text ?? '');
      if (wrapped) return wrapped;
    }
    const resolved = this.value(value);
    if (resolved) return this.wrappedCalls.get(identity(resolved));
  }

  private wrapperArgument(binding: Ref, depth = 0): Router | undefined {
    if (binding.node.type !== 'call') return;
    const name = this.modules.constructorName(binding);
    if (name === 'fastapi.testclient.TestClient' || name === 'starlette.testclient.TestClient') return;
    const targets = new Set(this.appArguments(binding, depth));
    const apps = [...targets].filter(target => target.app);
    for (const target of targets) {
      if (!target.app) this.issue(target.issues, 'router passed to an unresolved call', binding);
    }
    for (const target of apps) {
      const issues = this.wrappers.get(target) ?? [];
      this.issue(issues, `ASGI wrapper ${callee(binding.node)?.text ?? binding.node.text} not resolved`, binding);
      this.wrappers.set(target, issues);
    }
    if (apps.length === 1) {
      this.wrappedCalls.set(identity(binding), apps[0]);
      return apps[0];
    }
  }

  private servedApp(value: Ref, seen = new Set<string>()): Router | undefined {
    const router = this.wrapped(value) ?? this.router(value);
    if (router) return router;
    const binding = this.value(value);
    if (!binding || seen.has(identity(binding))) return;
    seen.add(identity(binding));
    if (binding.node.type === 'conditional_expression') {
      const [yes, , no] = children(binding.node);
      for (const node of [yes, no]) {
        const candidate = node && this.servedApp(ref(binding.scope, node), seen);
        if (candidate?.app) this.issue(candidate.issues, 'conditional app expression unresolved', binding);
      }
      return;
    }
    return this.wrapperArgument(binding);
  }

  private assignment(scope: Scope, left: PyNode | undefined, value: PyNode, conditional: boolean) {
    const binding = ref(scope, value);
    const router = conditional ? undefined : this.router(binding);
    const wrapped = this.wrapped(binding) ?? (value.type === 'call' ? this.wrapperArgument(binding) :
      router ? undefined : this.servedApp(binding));
    if (left?.type !== 'identifier' || conditional) return;
    if (!this.bindings.has(scope)) this.bindings.set(scope, new Map());
    if (!this.wrappedBindings.has(scope)) this.wrappedBindings.set(scope, new Map());
    this.bindings.get(scope)?.set(left.text, wrapped ? undefined : router);
    if (wrapped) {
      this.wrappedBindings.get(scope)?.set(left.text, wrapped);
      if (value.type === 'call') this.wrappedCalls.set(identity(binding), wrapped);
    }
    else this.wrappedBindings.get(scope)?.delete(left.text);
  }

  private operation(binding: Ref, conditional: boolean, handler?: Ref, decorators?: PyNode[], main = false) {
    if (!handler && this.modules.constructorName(binding) === 'uvicorn.run') {
      if (!conditional) this.launches.push(binding);
      return false;
    }
    const fn = callee(binding.node);
    const receiver = field(fn, 'object');
    const method = field(fn, 'attribute')?.text;
    const router = this.router(receiver && ref(binding.scope, receiver));
    if (router && method) {
      this.register(router, binding, method, conditional, handler, decorators);
      return routeOperations.has(method) || method === 'middleware' || inert.has(method);
    }
    if (!handler) {
      this.mutation(binding, receiver);
      for (const arg of argumentsOf(binding.node)) {
        const value = arg.type === 'keyword_argument' ? field(arg, 'value') : arg;
        if (value) this.nested(binding.scope, value);
      }
      const targets = this.appArguments(binding);
      if (!this.helper(binding, targets, conditional, main)) {
        for (const target of targets) this.issue(target.issues, 'router passed to an unresolved call', binding);
      }
    }
    return false;
  }

  // The app an argument-free call of `fn` builds, when the project makes exactly one such call.
  factoryApp(fn: Ref) {
    const apps = this.factoryCalls.get(identity(fn));
    return apps?.size === 1 ? [...apps][0] : undefined;
  }

  // The app a launch command outside Python serves, when it is a project FastAPI app. `evaluate` builds the app of a
  // factory the command calls (uvicorn --factory, `gunicorn 'pkg:create()'`).
  commandApp(launch: Launch, entrypoint: string | null | undefined, evaluate: (fn: Ref) => { scope: Scope; name: string } | undefined) {
    if (launch.unresolved) return;
    const directory = posix.dirname(launch.file);
    const bases = [...new Set([directory === '.' ? '' : directory, ''])];
    const app = (value: Ref | undefined) => {
      const router = value && this.servedApp(value);
      return router?.app ? router : undefined;
    };
    // fastapi-cli serves an object that is a FastAPI instance itself (isinstance check), not a Starlette app or wrapper.
    const fastapi = (value: Ref | undefined) => {
      const router = value && !this.wrapped(value) ? this.router(value) : undefined;
      return router?.app && !router.starlette ? router : undefined;
    };
    if (launch.server !== 'fastapi' || launch.target) {
      const { target } = launch;
      const module = target && this.modules.commandModule(target.module, bases, launch.chdir);
      if (!target || !module) return;
      if (target.call) {
        const fn = this.modules.commandFunction(module, target.attr);
        const factory = fn && this.factoryApp(fn);
        // A factory the project only calls with arguments is not evaluated again for the command: its body may
        // change module-level routers, and the command's argument-free call may build a different app.
        if (factory || !fn || this.calledFactories.has(identity(fn))) return factory;
        const call = evaluate(fn);
        return call && app(this.modules.commandBinding(call.scope, call.name));
      }
      const binding = this.modules.commandBinding(module, target.attr);
      return launch.server === 'fastapi' ? fastapi(binding) : app(binding);
    }
    // fastapi run|dev (fastapi-cli 0.0.34 cli.py `_run` and discover.py): a path or --app selects the module by path,
    // defaulting to the first of main.py, app.py, api.py, app/main.py, app/app.py, app/api.py in the working
    // directory; otherwise `[tool.fastapi] entrypoint` in pyproject.toml. Without --app it serves `app`, else `api`,
    // when that is a FastAPI instance, else the first FastAPI instance in dir(module), which is not followed here.
    let module: Scope | undefined;
    if (launch.path !== undefined) {
      // As for module targets, the path must name the only such module in the project (see commandModule).
      const relative = posix.normalize(launch.path).replace(/^\.\/|\/+$/g, '');
      if (relative.startsWith('../') || relative.startsWith('/')) return;
      const only = this.modules.onlyModule([relative, relative + '/__init__.py'].filter(path => path.endsWith('.py')));
      if (!only) return;
      const found = new Set(bases.flatMap(base => {
        const path = posix.normalize(posix.join(base, launch.path!)).replace(/\/+$/, '');
        return [this.modules.modules.get(path), this.modules.modules.get(path + '/__init__.py')];
      }).filter(Boolean));
      if (!launch.chdir && (found.size !== 1 || !found.has(only))) return;
      module = only;
    } else if (launch.app === undefined && entrypoint !== undefined) {
      const match = entrypoint && /^([\w.]+):(\w+)$/.exec(entrypoint);
      // fastapi-cli reads pyproject.toml from the working directory, which a directory change moves.
      const target = match && !launch.chdir && this.modules.commandModule(match[1], ['']);
      return target ? fastapi(this.modules.commandBinding(target, match[2])) : undefined;
    } else {
      // The working directory is taken to be the project root, so only a root launch file is followed.
      if (directory !== '.' || launch.chdir) return;
      const file = ['main.py', 'app.py', 'api.py', 'app/main.py', 'app/app.py', 'app/api.py'].find(file => this.modules.modules.has(file));
      // Another module at the discovered path elsewhere in the project may be the one in the working directory.
      module = file ? this.modules.onlyModule([file]) : undefined;
    }
    if (!module) return;
    if (launch.app !== undefined) return fastapi(this.modules.commandBinding(module, launch.app));
    for (const name of ['app', 'api']) {
      if (!module.locals.has(name) && !module.imports.has(name)) continue;
      // A name fastapi-cli would skip only when it is not a FastAPI instance, which is not proven here.
      return fastapi(this.modules.commandBinding(module, name));
    }
  }

  applications(external: { site: Site; app?: Router }[] = []) {
    const inCode = this.launches.map(binding => {
      const node = positional(binding.node) ?? keyword(binding.node, 'app');
      if (!node) return;
      const literal = stringLiteral(node);
      const target = literal === undefined ? ref(binding.scope, node) : this.modules.launchTarget(binding.scope, literal);
      if (!target) return;
      const app = this.servedApp(target);
      return app?.app ? app : undefined;
    });
    const all = [...new Set(this.routers.values())].filter(router => router.app);
    // A launch file whose target is not read (`uvicorn $APP_MODULE`) cannot pick between apps; with a single app it
    // leaves the answers as they were without the file.
    const commands = all.length > 1 ? external : external.filter(launch => launch.app);
    const selected = [...inCode, ...commands.map(launch => launch.app)];
    const first = selected[0];
    if (first && selected.every(app => app === first)) {
      first.issues.push(...this.wrappers.get(first) ?? [], ...this.cutoffs);
      this.launchResolved = commands.length > 0;
      return this.served([first]);
    }
    // Without a resolved launch target a mounted app may also be served on its own (e.g. `uvicorn service:app` next to a
    // gateway that mounts it), so every app stays a candidate and the answers stay partial, as for any two apps.
    const apps = all;
    for (const launch of [...this.launches.map(site), ...commands.map(launch => launch.site)]) {
      this.launchConflicts.push({ ...launch, reason: 'uvicorn target unresolved or conflicting' });
    }
    for (const app of apps) {
      app.issues.push(...this.wrappers.get(app) ?? [], ...this.cutoffs);
      for (const launch of this.launches) this.issue(app.issues, 'uvicorn target unresolved or conflicting', launch);
      for (const launch of commands) app.issues.push({ ...launch.site, reason: 'uvicorn target unresolved or conflicting' });
    }
    return this.served(apps);
  }

  // Mounted apps that are not served on their own carry their ASGI wrapper partials on the routes reached through the mount.
  private served(apps: Router[]) {
    for (const app of this.mounted) if (!apps.includes(app)) app.issues.push(...this.wrappers.get(app) ?? []);
    return apps;
  }

  module(scope: Scope) {
    if (this.visited.has(scope)) return;
    this.visited.add(scope);
    const gate = this.gate;
    const decided = this.decided;
    const undecided = this.undecided;
    this.gate = undefined;
    this.decided = [];
    this.undecided = false;
    try {
      for (const dependency of this.modules.importsOf(scope)) this.module(dependency);
      this.scan(scope, scope.module.tree.rootNode, false);
    } finally {
      this.gate = gate;
      this.decided = decided;
      this.undecided = undecided;
    }
  }
}

// The loose path and settings prefixes of a route registered on router under path, when any prefix is a settings default.
function looseRoute(router: Router, path: string, rest: string, overrides: (Override | undefined)[]): Pick<Route, 'loose' | 'overrides'> {
  const found = [router.override, ...overrides].filter((override): override is Override => !!override);
  return found.length ? { loose: (router.override ? '\0' : router.prefix) + path + rest, overrides: found } : {};
}

// Whether a request may match both a loose route path (\0: any whole segments, the value of a settings prefix) and a
// path: segments match when equal or when either is a parameter or unresolved; a path parameter matches the rest.
function mayMatch(loose: string, path: string) {
  const split = (text: string) => text.replace(/\0/g, '/\0/').split('/').filter(Boolean);
  const wild = (segment: string) => segment.includes('{') || segment.includes('<?>');
  const rest = (segment: string) => /\{\w+:path\}/.test(segment);
  const match = (a: string[], b: string[]): boolean => {
    if (a[0] === '\0') return match(a.slice(1), b) || b.length > 0 && match(a, b.slice(1));
    if (!a.length || !b.length) return a.length === b.length || [...a, ...b].some(rest);
    if (rest(a[0]) || rest(b[0])) return true;
    return (wild(a[0]) || wild(b[0]) || a[0] === b[0]) && match(a.slice(1), b.slice(1));
  };
  return match(split(loose), split(path));
}

type Entry = {
  route?: Route; mount?: Mount; path: string; loose?: string; middleware: BackendLayer[]; issues: BackendIssue[]; notes: string[]; conditional: boolean;
  shadow?: BackendEndpoint['shadow'];
};

// What an app answers, in the order its router tries it, with each mounted app's entries in place of its mount (at
// most 4 mounts deep). A mounted app runs behind the middleware of every app above it, outermost first, and its own
// middleware; the parent's `dependencies=` and router dependencies are not applied to it (a Mount is a plain ASGI
// route, not an APIRoute). The mounted app sees the remaining path (Mount.matches child scope `path`, or `root_path`
// and get_route_path in newer Starlette), so its route paths follow the mount path. After them, the mount itself
// answers every other request under its path: Starlette does not fall back to routes registered after a full match.
//
// A mount whose path is not fully resolved, or that is off at the default config, and everything reached through it, is
// a shadow entry: Starlette's Mount matches only under its own prefix, so it never takes a request from a resolved
// route; it only adds a partial to the answers it may precede (see backendWrappers).
function* entries(router: Router, prefix = '', middleware = router.middleware, issues: BackendIssue[] = [], notes: string[] = [],
  conditional = false, path = new Set([router]), shadow?: Entry['shadow']): Generator<Entry> {
  let next = 0;
  for (let index = 0; index <= router.routes.length; index++) {
    for (; next < router.mounts.length && router.mounts[next].index === index; next++) {
      const mount = router.mounts[next];
      const at = prefix + mount.path;
      const inherited = [...issues, ...mount.issues];
      const seen = [...notes, ...mount.notes];
      const cond = conditional || mount.conditional;
      const { target } = mount;
      const mountSite = site(mount.binding);
      const hidden = shadow ?? (mount.off ? { ...mount.off, absent: true } : at.includes('<?>') ?
        { ...mountSite, reason: `mount ${mount.label} with unresolved path ${at.replace(/\{(\w+)(?::\w+)?\}/g, ':$1')} registered earlier may match` } : undefined);
      let chain = middleware;
      let reason: string | undefined;
      if (target && (path.has(target) || path.size > 4)) reason = 'mounted sub-application depth exceeded';
      else if (target) {
        chain = [...middleware, ...target.middleware];
        inherited.push(...target.issues);
        seen.push(...target.notes);
        yield* entries(target, at, chain, inherited, seen, cond, new Set(path).add(target), hidden);
        reason = 'no indexed route of the mounted application matches';
      }
      yield { mount, path: at + '/{path:path}', middleware: chain, conditional: cond, notes: seen, shadow: hidden,
        issues: reason ? [...inherited, { ...site(mount.binding), reason }] : inherited };
    }
    const route = router.routes[index];
    if (route) yield { route, path: prefix + route.path, loose: route.loose && prefix + route.loose, middleware, issues: [...issues, ...route.issues], notes: [...notes, ...route.notes],
      conditional: conditional || route.conditional, shadow };
  }
}

// The built-in docs routes of an app and of every app mounted in it, under their mount paths.
function* docsRoutes(router: Router, prefix = '', path = new Set([router])): Generator<[string, Router]> {
  for (const docs of router.docs) yield [prefix + docs, router];
  for (const mount of router.mounts) {
    if (mount.target && !path.has(mount.target) && path.size <= 4) yield* docsRoutes(mount.target, prefix + mount.path, new Set(path).add(mount.target));
  }
}

export async function analyzeFastApi(root: string) {
  const parser = await loadParser('python');
  const parsed: PyModule[] = [];
  // Modules standing for a launch command's factory call, released with the parsed sources.
  const synthetic: PyModule[] = [];
  const backend: BackendIndex = {
    framework: 'fastapi', revision: BACKEND_INDEX_REVISION, version: version(root), layers: [], endpoints: [], issues: [],
    notes: ['# not shown: ServerErrorMiddleware, ExceptionMiddleware, AsyncExitStackMiddleware (FastAPI), exception handlers']
  };
  try {
    let bytesLeft = 32 * 1024 * 1024;
    for (const file of pythonFiles(root)) {
      const absolute = join(root, file);
      bytesLeft -= statSync(absolute).size;
      if (parsed.length >= 4096 || bytesLeft < 0) {
        backend.issues.push({ file, line: 1, reason: 'Python source analysis limit reached' });
        break;
      }
      const tree = parser.parse(readFileSync(absolute, 'utf8'));
      if (!tree) backend.issues.push({ file, line: 1, reason: 'Python source could not be parsed' });
      else {
        if (tree.rootNode.hasError) backend.issues.push({ file, line: 1, reason: 'Python syntax incomplete' });
        parsed.push({ file, tree });
      }
    }
    const modules = new PyModules(parsed);
    const registration = new Registration(modules, root, hasFrontend(backend.version));
    for (const module of modules.modules.values()) registration.module(module);
    const { launches, limit } = launchCommands(root);
    const entrypoint = pyprojectEntrypoint(root);
    // A factory a launch command calls with no arguments and the project never calls that way is evaluated through
    // a module holding just that call, placed at the launch file line so call-site partials point at the command.
    const evaluate = (launch: Launch) => (fn: Ref) => {
      const dotted = fn.scope.module.file.replace(/(?:\/__init__)?\.py$/, '').replace(/\//g, '.');
      const name = nameOf(fn.node);
      if (!name || !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(dotted) || fn.scope.parent) return;
      const binding = '__neorion_launch_app__';
      const tree = parser.parse('\n'.repeat(launch.line - 1) + `from ${dotted} import ${name}; ${binding} = ${name}()\n`);
      if (!tree) return;
      const module = { file: launch.file, tree };
      synthetic.push(module);
      const scope = modules.scope(module, tree.rootNode, `${launch.file}:${launch.line}#launch`);
      registration.module(scope);
      return { scope, name: binding };
    };
    const external: { site: Site; app?: Router; text?: string }[] = launches.flatMap(launch => {
      const app = registration.commandApp(launch, entrypoint, evaluate(launch));
      const at = { site: { file: launch.file, line: launch.line }, text: launch.text };
      // gunicorn serving a project app without a visible uvicorn worker class (it may be set in a config file) is
      // counted as unresolved; one serving anything else (a WSGI app) is not about this project's FastAPI apps.
      if (launch.worker === false) return app ? [at] : [];
      return [{ ...at, app }];
    });
    // Launch files past the scan limit were not read: one of them may serve another app.
    if (limit) external.push({ site: { file: limit, line: 1 } });
    const apps = registration.applications(external);
    if (registration.launchResolved) {
      for (const { site: at, text, app } of external) {
        const configured = entrypoint && (text === 'fastapi run' || text === 'fastapi dev') ? ` (pyproject.toml [tool.fastapi] entrypoint ${entrypoint})` : '';
        if (app) backend.notes!.push(`# launch target: ${at.file}:${at.line} ${text}${configured}`);
      }
    }
    if (apps.length > 1) for (const issue of registration.launchConflicts) backend.issues.push({ ...issue, endpoints: [] });
    const layerIds = new Map<string, number>();
    const intern = (layer: BackendLayer) => {
      const key = JSON.stringify(layer);
      const existing = layerIds.get(key);
      if (existing !== undefined) return existing;
      const id = backend.layers.push(layer) - 1;
      layerIds.set(key, id);
      return id;
    };
    if (!apps.length) backend.issues.push({ file: '.', line: 1, reason: 'FastAPI app registration unresolved' });
    if (!backend.version.verified) backend.issues.push({
      file: apps[0] ? site(apps[0].binding).file : '.', line: apps[0] ? site(apps[0].binding).line : 1,
      reason: backend.version.value ? `semantics not verified for fastapi ${backend.version.value}` : 'fastapi version unknown'
    });
    if (apps.length === 1) backend.issues.push(...apps[0].issues);
    // Registrations that may hide routes are reported on unmatched targets as well as on the routes that carry them.
    // An app's mount answers every request under its path itself, so its partials never explain a missing target
    // elsewhere; an APIRouter mount carried by included routes still does.
    const coverage = /^(?:included router unresolved|router passed to an unresolved call|mounted sub-application not indexed)$/;
    const served = new Map(apps.map(app => [app, [...entries(app)]]));
    // A path built from a settings default moves when the env file sets that value: the route may then answer a
    // request that matched a later route, or one that matched nothing.
    const moved = (issue: BackendIssue) => issue.reason === 'settings prefix may be overridden by env file';
    const hidden = new Set(apps.flatMap(app => served.get(app)!.flatMap(entry => entry.route ? entry.issues : []))
      .filter(issue => (coverage.test(issue.reason) || moved(issue)) && !apps.some(app => app.issues.includes(issue))));
    for (const issue of hidden) backend.issues.push({ ...issue, endpoints: [] });
    for (const app of apps) {
      for (const [rawPath, owner] of docsRoutes(app)) {
        (backend.builtins ??= []).push({ ...site(owner.binding), rawPath, methods: ['GET', 'HEAD'], reason: 'FastAPI built-in docs route may answer this path' });
      }
      const earlier: BackendIssue[] = [];
      // Mounts at a settings default registered earlier, with the path their own mount is under: BaseSettings reads
      // every field from the environment (any env var, not only an env file), so under another value such a mount
      // matches any request under that path and takes it from every later entry.
      const overridable: { under: string; issue: BackendIssue }[] = [];
      // Routes registered earlier under a router prefix at a settings default: under another value one may match the
      // request of a later entry (whatever its method for a mount). Not of a later route under the same setting,
      // which moves with it.
      const prefixed: { loose: string; methods: string[]; overrides: Override[] }[] = [];
      for (const entry of served.get(app)!) {
        const { route, mount } = entry;
        const issues = [...apps.length > 1 ? app.issues : [], ...entry.issues];
        for (const issue of earlier) if (!issues.some(other => other.file === issue.file && other.line === issue.line && other.reason === issue.reason)) issues.push(issue);
        for (const issue of entry.issues) if (moved(issue) && !earlier.some(other => other.file === issue.file && other.line === issue.line)) earlier.push(issue);
        for (const { under, issue } of overridable) if (!under || entry.path.startsWith(under + '/')) issues.push(issue);
        for (const earlier of prefixed) {
          if (route && !earlier.methods.includes('*') && !route.methods.some(method => method === '*' || earlier.methods.includes(method))) continue;
          if (!mayMatch(earlier.loose, entry.path)) continue;
          for (const { name, issue } of earlier.overrides) {
            if (route?.overrides?.some(other => other.name === name) || issues.includes(issue)) continue;
            issues.push(issue);
          }
        }
        if (route?.overrides && entry.loose) prefixed.push({ loose: entry.loose, methods: route.methods, overrides: route.overrides });
        if (mount?.settings && !route) overridable.push({
          under: entry.path.slice(0, entry.path.length - '/{path:path}'.length - mount.path.length),
          issue: { ...site(mount.binding), reason: `mount path from ${mount.settings} may be overridden by environment` }
        });
        const notes = new Set([...app.notes, ...entry.notes]);
        if (apps.length > 1) issues.push({ ...site(app.binding), reason: 'multiple application registrations' });
        const layers: BackendLayer[] = [];
        if (route) {
          if (/\{[^}]+:(?:path|(?!(?:int|float|str|uuid)\})\w+)\}/.test(entry.path)) issues.push({ ...site(route.binding), reason: 'path match uncertain' });
          const depends = new Depends(modules, (reason, at) => issues.push({ ...at, reason }),
            { legacy: backend.version.verified, atLeast: target => versionAtLeast(backend.version, target) });
          for (const dependency of route.dependencies) {
            depends.solve(dependency, [`${dependency.scope} dependencies`], [], new Set());
          }
          if (route.inject && !route.opaqueHandler) depends.signature(route.handler, [], [], new Set());
          depends.finish();
          for (const note of depends.notes.values()) notes.add(note);
          layers.push(...depends.layers);
        }
        const chain = [...entry.middleware, ...layers].map(intern);
        const handler = route ? { ...site(route.handler), name: nameOf(route.handler.node) } :
          { ...site(mount!.binding), name: `mount ${mount!.label}` };
        for (const method of route?.methods ?? ['*']) {
          const endpoint: BackendEndpoint = {
            id: backend.endpoints.length, path: entry.path.replace(/\{(\w+)(?::\w+)?\}/g, ':$1') || '/',
            rawPath: entry.path, method, handler, site: site(route?.binding ?? mount!.binding), chain,
            flags: entry.conditional ? ['cond'] : undefined, notes: [...notes], app: apps.length > 1 ? site(app.binding) : undefined,
            shadow: entry.shadow
          };
          backend.endpoints.push(endpoint);
          for (const issue of issues) backend.issues.push({ ...issue, endpoints: [endpoint.id] });
        }
      }
    }
    return { backend, files: parsed.map(module => module.file) };
  } finally {
    for (const module of [...parsed, ...synthetic]) module.tree.delete();
    parser.delete();
  }
}

// Field values passed to a settings constructor (`Settings(api_prefix="/x")`, positional or ** arguments) override the
// class defaults; underscore options such as `_env_file` do not.
function overridesSettings(call: PyNode) {
  return argumentsOf(call).some(arg => arg.type !== 'keyword_argument' || !(field(arg, 'name')?.text ?? '').startsWith('_'));
}
