import { classify } from '../VerifiedVersions';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import type { Parser } from 'web-tree-sitter';
import { BACKEND_INDEX_REVISION } from '../../../../mcp/Index';
import { pythonManifestPaths, readPythonManifest } from '../../BackendProbe';
import type { BackendEndpoint, BackendIndex, BackendIssue, BackendLayer, Site } from '../BackendTypes';
import { RunEnv } from '../RunEnv';
import { loadParser } from '../treesitter/Load';
import { argumentsOf, callee, callText, children, definition, descendants, field, keyword, nameOf, positional, statements, stringLiteral, unwrap, type PyModule, type PyNode } from '../treesitter/PySyntax';
import { ConfigGuards, type GuardAssumption, type GuardResult } from './ConfigGuards';
import { bindFunction, classMember, dependencyList, Depends, parameterName, type Dependency } from './Depends';
import { launchCommands, pyprojectEntrypoint, type Launch, type ScriptTarget } from './Launchers';
import { identity, importDependencies, moduleFileAt, PyModules, ref, site, statementImports, treeImports, type Ref, type Scope, type Value } from './PyModules';

const ignored = new Set(['node_modules', 'vendor', 'venv', '__pycache__', 'site-packages', 'build', 'dist']);
const nonRuntimePath = /(?:^|\/)(?:e2e|(?:\w+[_-])?tests?|test[_-]\w+|testing|__tests__|docs?|examples?|demos?|samples?|scripts?|migrations?|alembic|benchmarks?|fixtures?|playgrounds?)(?:\/|$)|(?:^|\/)(?:test_[^/]+|[^/]+_test|conftest)\.py$/i;
const appText = /\b(?:FastAPI|Starlette)\s*\(|\buvicorn\.run\s*\(|class\s+\w+\([^)]*\b(?:FastAPI|Starlette)\b/;
const routerText = /\bAPIRouter\s*\(|class\s+\w+\([^)]*\bAPIRouter\b/;
const scriptText = /\b(?:FastAPI|Starlette)\s*\(|\b(?:uvicorn|gunicorn|hypercorn)\b|class\s+\w+\([^)]*\b(?:FastAPI|Starlette)\b/;
const envLimit = (name: string, fallback: number) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback; };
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
  // Handler wrappers of the route class (route_class / route_class_override get_route_handler overrides), outermost
  // first. include_router keeps them: it re-adds each APIRoute with route_class_override=type(route).
  wrappers?: BackendLayer[];
  // Signature-preserving endpoint decorator wrappers below the route decorator, outermost first.
  decorators?: BackendLayer[];
  off?: Gate;
  lazy?: Lazy;
};
// A feature a lazy registry entry registers on the first request it matches (see lazyRegistry): its routes exist only
// for request paths that start with one of the prefixes or end with one of the suffixes.
type Lazy = { prefixes: string[]; suffixes: string[] };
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
  lazy?: Lazy;
};
// A guard condition that is off at the default config, and the registrations it keeps out.
type Gate = { at: Site; text: string; env: boolean; detail: string; assumptions: GuardAssumption[] };
type Include = {
  included: Router; binding: Ref; conditional: boolean; path: string; override?: Override;
  dependencies: Dependency[]; issues: BackendIssue[]; notes: string[];
  at: number; issuesAt: number; callerModule: string; off?: Gate; lazy?: Lazy;
};
type RouterStep =
  | { kind: 'route'; route: Route; module: string }
  | { kind: 'mount'; mount: Mount }
  | { kind: 'include'; include: Include; module: string };
type MaterializedItem =
  | { kind: 'route'; route: Route; stepIndex: number; module: string }
  | { kind: 'mount'; mount: Mount };
type MaterializedRouter = {
  items: MaterializedItem[];
  ownCount: number;
  emptyIssues: { stepIndex: number; module: string; issues: BackendIssue[] }[];
};
type Router = {
  app: boolean; starlette: boolean; binding: Ref; prefix: string; override?: Override; dependencies: Dependency[];
  routes: Route[]; mounts: Mount[]; steps: RouterStep[]; middleware: BackendLayer[]; issues: BackendIssue[]; notes: string[];
  // FastAPI built-in docs routes, relative to the app (see docsPaths).
  docs: string[];
  // Handler wrappers of the router's route_class, given to every APIRoute it registers (see routeClass).
  routeClass?: BackendLayer[];
};
// Arguments of a call as Python binds them to parameters: positional values in order and keyword values by name.
type CallArguments = { positional: Ref[]; keywords: Map<string, Ref> };

// Attributes APIRouter.__init__ (and starlette Router.__init__) always assigns on the instance, so a class attribute of
// that name on an APIRouter subclass is never read (fastapi 0.79.1 routing.py APIRouter.__init__ `self.route_class =
// route_class`, `self.dependencies = list(dependencies or [])`, ...).
const routerInstanceAttributes = new Set(['prefix', 'tags', 'dependencies', 'deprecated', 'include_in_schema', 'responses',
  'callbacks', 'dependency_overrides_provider', 'route_class', 'default_response_class', 'generate_unique_id_function',
  'routes', 'redirect_slashes', 'default', 'on_startup', 'on_shutdown']);

// Python parameters of a function definition, without the leading `self`.
function parameters(fn: PyNode) {
  const named: { name: string; keywordOnly: boolean; fallback?: PyNode }[] = [];
  let star: string | undefined;
  let doubleStar: string | undefined;
  let keywordOnly = false;
  let supported = true;
  const all = children(field(fn, 'parameters'));
  for (const param of all.slice(1)) {
    if (param.type === 'keyword_separator') keywordOnly = true;
    else if (param.type === 'positional_separator') supported = false;
    else if (param.type === 'list_splat_pattern') {
      star = children(param).find(child => child.type === 'identifier')?.text;
      keywordOnly = true;
    } else if (param.type === 'dictionary_splat_pattern') doubleStar = children(param).find(child => child.type === 'identifier')?.text;
    else {
      const name = param.type === 'identifier' ? param.text : nameOf(param) || children(param).find(child => child.type === 'identifier')?.text;
      if (!name) supported = false;
      else named.push({ name, keywordOnly, fallback: field(param, 'value') });
    }
  }
  const self = all[0];
  const selfName = self?.type === 'identifier' ? self.text : self?.type === 'typed_parameter' ? children(self)[0]?.text : undefined;
  return { named, star, doubleStar, self: selfName, supported: supported && !!selfName };
}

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
  // Guard assumptions that decided whether a `uvicorn.run` call runs at the default config (see operation).
  private readonly launchGuards: { gate?: Gate; assumptions: GuardAssumption[] }[] = [];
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
  private assumptions: GuardAssumption[] = [];
  // Depth of if/elif/else branches (decided at the default config) around the statement being scanned.
  private branchDepth = 0;
  // The module file currently running top-level statements (preserved across helper/factory calls made from it).
  private activeModule?: string;
  // Whether the function or module body being scanned runs conditionally as a whole (see scan).
  private bodyConditional = false;
  // Lazy registry entries to register once every eager registration is known (see lazyRegistry and finalize).
  private readonly lazyEntries: (() => void)[] = [];
  // A lazy registry entry is registering: its place in the route order is known (after every eager registration).
  private lazyRun = false;
  // Assignments to `<app>.state.<attr>` made while the app registers, with the app's step count at that point.
  private readonly stateWrites: { router: Router; attr: string; binding: Ref; at: number; conditional: boolean }[] = [];
  // Lazy entries placed at a reserved slot, per app: the slot (a step count) and how many steps each inserted.
  private readonly slotted = new Map<Router, { at: number; count: number }[]>();
  // Parallel per-issue source module tracking for Router.issues so same-file post-include issues stay excluded.
  private readonly issueModules = new WeakMap<BackendIssue[], string[]>();
  private readonly guards: ConfigGuards;
  // applications() selected the served app from launch targets that all agree.
  launchResolved = false;
  // Launch sites whose targets are unresolved or disagree, reported when no single route answers.
  readonly launchConflicts: BackendIssue[] = [];

  constructor(private readonly modules: PyModules, private readonly root: string, private readonly frontend = false) {
    this.guards = new ConfigGuards(modules, new RunEnv(root), {
      property: (value, name, issues) => this.settingsProperty(value, name, issues),
      fallback: member => this.settingsDefault(member)
    });
  }

  private value(value: Ref | undefined) {
    return this.modules.local(value);
  }

  private pushIssues(target: BackendIssue[], items: BackendIssue[], module = this.activeModule) {
    if (!items.length) return;
    const modules = this.issueModules.get(target) ?? [];
    for (const item of items) {
      const index = target.push(item) - 1;
      if (module) modules[index] = module;
    }
    this.issueModules.set(target, modules);
  }

  private issue(issues: BackendIssue[], reason: string, binding: Ref) {
    this.pushIssues(issues, [{ ...site(binding), reason }], this.activeModule ?? binding.scope.module.file);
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
    const object = field(value.node, 'object');
    const receiver = this.value(object && ref(value.scope, object));
    if (receiver?.node.type !== 'call') return;
    const fn = callee(receiver.node);
    const target = this.value(fn && ref(receiver.scope, fn));
    if (target?.node.type === 'class_definition' && this.settingsClass(target)) {
      if (overridesSettings(receiver.node)) return;
      return this.settingsMember(target, receiver, name, issues);
    }
    if (target?.node.type === 'function_definition') {
      const annotation = field(target.node, 'return_type');
      // The class default holds only when every return builds the class without field values (e.g. an lru_cache'd
      // `return Settings()`); `Settings(prefix="/x")` or any other return may override it.
      const body = field(target.node, 'body');
      const returns = body ? [...descendants(body)].filter(node => node.type === 'return_statement') : [];
      const first = !annotation && returns.length ? unwrap(children(returns[0])[0]) : undefined;
      const firstFn = first?.type === 'call' ? callee(first) : undefined;
      const cls = this.value(annotation ? ref(target.scope, annotation) : firstFn && ref(target.scope, firstFn));
      if (cls?.node.type !== 'class_definition' || !this.settingsClass(cls)) return;
      // A return may also build a class picked at runtime (`config = environments[env]; return config()`): the default
      // holds only when every candidate class reads the same field declaration and nothing else sets it.
      const local = this.modules.scope(target.scope.module, target.node, identity(target) + '#settings', target.scope);
      const candidates: Ref[] = [];
      const plain = returns.length > 0 && returns.every(node => {
        const value = unwrap(children(node)[0]);
        if (value?.type !== 'call' || overridesSettings(value)) return false;
        const fn = callee(value);
        if (this.value(fn && ref(target.scope, fn))?.node === cls.node) return candidates.push(cls) > 0;
        // A picked class built with any argument (e.g. a per-profile `_env_file=`) is not read here: stay unresolved.
        const picked = fn && !argumentsOf(value).length && this.pickedClasses(local, fn);
        return !!picked && candidates.push(...picked) > 0;
      });
      if (!plain) return;
      // Every return contributes its class; a lone direct construction keeps the plain default.
      if (candidates.every(candidate => candidate.node === cls.node)) return this.settingsMember(cls, receiver, name, issues);
      const found = new Map<string, BackendIssue>();
      const members = candidates.map(candidate => {
        const own: BackendIssue[] = [];
        const member = this.settingsTouched(candidate, name) ? undefined : this.settingsMember(candidate, receiver, name, issues && own);
        for (const issue of own) found.set(`${issue.file}:${issue.line}:${issue.reason}`, issue);
        return member;
      });
      if (members.every(member => member && identity(member) === identity(members[0]!))) {
        issues?.push(...found.values());
        return members[0];
      }
    }
  }

  // Settings classes a local callee picks (`config = environments[env]`): every value of a module-level dict, tuple
  // or list literal it subscripts, or either branch of a conditional; undefined unless all are settings classes.
  private pickedClasses(scope: Scope, node: PyNode): Ref[] | undefined {
    const bound = node.type === 'identifier' ? scope.locals.get(node.text) : ref(scope, node);
    const picked = bound && unwrap(bound.node);
    if (!bound || !picked) return;
    let entries: Ref[] = [];
    if (picked.type === 'conditional_expression') {
      const [yes, , no] = children(picked);
      if (yes && no) entries = [ref(bound.scope, yes), ref(bound.scope, no)];
    } else if (picked.type === 'subscript') {
      const object = field(picked, 'value');
      const literal = this.value(object && ref(bound.scope, object));
      if (!literal || literal.scope.parent || !['dictionary', 'tuple', 'list'].includes(literal.node.type)) return;
      const values = children(literal.node).map(entry => literal.node.type !== 'dictionary' ? entry : entry.type === 'pair' ? field(entry, 'value') : undefined);
      if (values.some(entry => !entry || entry.type === 'list_splat')) return;
      entries = values.map(entry => ref(literal.scope, entry!));
    }
    const classes = entries.map(entry => this.value(entry));
    return classes.length && classes.every(cls => cls?.node.type === 'class_definition' && this.settingsClass(cls)) ? classes as Ref[] : undefined;
  }

  // A local settings class (or base) that may set a field at construction: an __init__, a root/model validator, or a
  // field validator naming it.
  private settingsTouched(cls: Ref, name: string, seen = new Set<string>()): boolean {
    if (seen.has(identity(cls)) || seen.size >= 12) return seen.size >= 12;
    seen.add(identity(cls));
    const sets = (decorator: PyNode) => decorator.type === 'decorator' && (/(?:root|model)_validator\b/.test(decorator.text) ||
      /validator\b/.test(decorator.text) && [...descendants(decorator)].some(arg => ['*', name].includes(stringLiteral(arg) ?? '')));
    const touches = statements(cls.node).some(statement => nameOf(definition(statement)) === '__init__' || children(statement).some(sets));
    return touches || children(field(cls.node, 'superclasses')).some(base => {
      const parent = this.value(ref(cls.scope, base));
      return parent?.node.type === 'class_definition' && this.settingsTouched(parent, name, seen);
    });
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

  private withoutGuard<T>(fn: () => T): T {
    const gate = this.gate, assumptions = this.assumptions;
    this.gate = undefined;
    this.assumptions = [];
    try { return fn(); } finally { this.gate = gate; this.assumptions = assumptions; }
  }

  private applyGuard(notes: string[], issues: BackendIssue[], recordIssues = !this.gate, off = this.gate) {
    const items = off ? off.assumptions : this.assumptions;
    for (const item of items) {
      if (!notes.includes(item.note)) notes.push(item.note);
      const reason = item.kind === 'env' ? 'env default assumed' : 'settings default assumed';
      if (recordIssues && !issues.some(o => o.file === item.at.file && o.line === item.at.line && o.reason === reason)) {
        issues.push({ ...item.at, reason });
      }
    }
    if (off && !items.length && !notes.includes(`# assumes ${off.text} is false (${off.at.file}:${off.at.line})`)) {
      notes.push(`# assumes ${off.text} is false (${off.at.file}:${off.at.line})`);
    }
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
    const layer: BackendLayer = { ...site(binding), kind: 'middleware', name: element?.node.text ?? name.text, call, scope: 'app', via: [via],
      def: at && [at.file, at.line], flags: conditional ? ['cond'] : undefined };
    if (via === 'middleware=') router.middleware.push(layer);
    else router.middleware.unshift(layer);
  }

  // Optional features a registry registers lazily: an ASGI middleware class whose module imports `<entry>.<module
  // field>` with importlib.import_module (directly or handed to an executor or partial) and calls `<entry>.<register
  // field>(app, module)`, given (or defaulting to) a module-level tuple or list of entries of one class. Each entry's
  // registration runs after every eager registration of the app, in registry order (see finalize): routes are tried in
  // registration order, so the eager ones come first. Its routes only answer requests the entry matches.
  private lazyRegistry(router: Router, binding: Ref, cls: PyNode, conditional: boolean) {
    const middleware = this.value(ref(binding.scope, cls));
    if (middleware?.node.type !== 'class_definition' || !middleware.scope.module.tree.rootNode.text.includes('import_module')) return;
    const loader = this.lazyLoader(middleware.scope);
    if (!loader) return;
    const label = nameOf(middleware.node);
    // The registry: an argument of add_middleware, else a default of the class's __init__ parameters.
    const init = statements(middleware.node).map(definition).find(node => node.type === 'function_definition' && nameOf(node) === '__init__');
    const passed = argumentsOf(binding.node).filter(arg => arg.id !== cls.id && nameOf(arg) !== 'middleware_class');
    // A positional or unpacked (`*args`, `**opts`) argument may bind the registry parameter: which one is not known.
    if (passed.some(arg => arg.type !== 'keyword_argument')) {
      this.issue(router.issues, `lazy feature registry of ${label} unresolved (positional or unpacked middleware arguments)`, binding);
      return;
    }
    const candidates = [
      ...passed.map(arg => arg.type === 'keyword_argument' ? field(arg, 'value') : arg.type.endsWith('_splat') ? undefined : arg)
        .flatMap(node => node ? [ref(binding.scope, node)] : []),
      ...children(field(init, 'parameters')).filter(param => !passed.some(arg => arg.type === 'keyword_argument' && nameOf(arg) === parameterName(param)))
        .flatMap(param => field(param, 'value') ? [ref(middleware.scope, field(param, 'value')!)] : [])
    ];
    let registry: Ref | undefined, entry: Ref | undefined;
    for (const candidate of candidates) {
      const list = this.value(candidate);
      if (!list || list.scope.parent || !['tuple', 'list'].includes(list.node.type)) continue;
      const items = children(list.node);
      const classes = items.map(item => item.type === 'call' ? this.value(ref(list.scope, callee(item)!)) : undefined);
      if (items.length && classes.every(found => found?.node.type === 'class_definition' && found.node.id === classes[0]!.node.id)) {
        registry = list;
        entry = classes[0];
        break;
      }
    }
    if (!registry || !entry) {
      this.issue(router.issues, `lazy feature registry of ${label} unresolved`, binding);
      return;
    }
    const fields = this.lazyFields(entry);
    const matching = this.lazyMatching(entry);
    const moduleField = fields && [...loader.imports].filter(name => fields.some(item => item.name === name));
    const registerField = fields && [...loader.calls].filter(name => fields.some(item => item.name === name) && !moduleField?.includes(name));
    if (!fields || !matching || moduleField?.length !== 1 || registerField?.length !== 1) {
      this.issue(router.issues, `lazy feature registry ${nameOf(entry.node)} entries unresolved`, registry);
      return;
    }
    const model = this.lazyModel(middleware, matching.methods);
    if (model.gate) {
      this.issue(router.issues, `lazy feature registry ${nameOf(entry.node)} loads under an unmodeled condition (${model.gate.text.replace(/\s+/g, ' ')})`, ref(middleware.scope, model.gate));
      return;
    }
    for (const rewrite of model.rewrites) this.issue(router.issues, `route table reordered by ${callee(unwrap(field(rewrite, 'right'))!)!.text}`, ref(middleware.scope, rewrite));
    // A root path stripped from the request path before the entries' path tests: one read from the environment is
    // assumed at its default (matched paths are then the request paths the routes see).
    const rootNotes: string[] = [];
    for (const root of model.roots) {
      const init = statements(middleware.node).map(definition).find(node => node.type === 'function_definition' && nameOf(node) === '__init__');
      const bound = root.node.type === 'identifier' ? [...descendants(root.fn)].find(node => node.type === 'assignment' && field(node, 'left')?.text === root.node.text) : undefined;
      const sources = [...descendants(bound ? field(bound, 'right')! : root.node)].filter(node => node.type === 'attribute' && field(node, 'object')?.text === 'self');
      for (const source of root.node.type === 'attribute' ? [root.node] : sources) {
        const assigned = init && [...descendants(init)].find(node => node.type === 'assignment' && field(node, 'left')?.text === source.text);
        let value = assigned && unwrap(field(assigned, 'right'));
        while (value?.type === 'call' && /^(?:r|l)?strip$/.test(field(callee(value), 'attribute')?.text ?? '')) value = unwrap(field(callee(value), 'object'));
        const scope = value && this.modules.scope(middleware.scope.module, init!, `${identity(middleware)}#lazy-root`, middleware.scope, new Map());
        const result = value && this.guards.evaluate(scope!, value);
        for (const assumption of result?.assumptions ?? []) if (!rootNotes.includes(assumption.note)) rootNotes.push(assumption.note);
      }
    }
    // A registration in a branch that is not taken by default (`if disabled: <register all at startup>; return`) still
    // registers every entry when that branch passes the same registry on.
    let fn: PyNode | null = binding.node;
    while (fn && fn.type !== 'function_definition') fn = fn.parent;
    const inside = (node: PyNode, outer: PyNode) => node.startIndex >= outer.startIndex && node.endIndex <= outer.endIndex;
    const returning = (node: PyNode) => {
      for (let parent = node.parent; parent && parent.id !== fn!.id; parent = parent.parent) {
        if (parent.type === 'block' && /^(?:if_statement|elif_clause|else_clause)$/.test(parent.parent?.type ?? '') &&
            statements(parent).some(statement => statement.type === 'return_statement') && !inside(binding.node, parent)) return true;
      }
      return false;
    };
    const elsewhere = !!fn && [...descendants(fn)].some(node => node.type === 'call' && returning(node) &&
      argumentsOf(node).some(arg => this.value(ref(binding.scope, arg.type === 'keyword_argument' ? field(arg, 'value') ?? arg : arg))?.node.id === registry!.node.id));
    const lazyConditional = conditional && !(elsewhere && !this.bodyConditional);
    const receiver = field(callee(binding.node), 'object')!;
    const app = ref(binding.scope, receiver);
    const assumptions = this.assumptions;
    // Reserved slots, read once every registration of the app is known (the first entry run, see finalize).
    let slots: Map<number, number> | undefined;
    const slotOf = (index: number) => (slots ??= this.lazySlots(router, registry!, fields, model.slots, label)).get(index);
    children(registry.node).forEach((item, index) => {
      const call = ref(registry!.scope, item);
      const values = this.lazyValues(call, fields);
      const literal = (name: string) => {
        const value = values?.get(name);
        const resolved = value && this.value(value);
        return resolved ? stringLiteral(resolved.node) : undefined;
      };
      const strings = (names: Set<string>) => [...names].flatMap(name => {
        const value = values?.get(name);
        const resolved = value && this.value(value);
        if (!resolved) return [undefined];
        if (['tuple', 'list'].includes(resolved.node.type)) return children(resolved.node).map(node => stringLiteral(this.value(ref(resolved.scope, node))?.node));
        return [stringLiteral(resolved.node)];
      });
      const name = literal('name');
      const entryLabel = `${nameOf(entry!.node)} ${name !== undefined ? JSON.stringify(name) : `#${index + 1}`}`;
      const prefixes = strings(matching.prefixes), suffixes = strings(matching.suffixes);
      const dotted = literal(moduleField[0]);
      const register = values?.get(registerField[0]);
      const unresolved = (reason: string) => this.issue(router.issues, `lazy feature ${entryLabel} ${reason}`, call);
      if (!values) return unresolved('arguments unresolved');
      if ([...prefixes, ...suffixes].some(value => value === undefined || value.includes('\\'))) return unresolved('path prefixes unresolved');
      const target = dotted !== undefined ? this.modules.commandModule(dotted, ['']) : undefined;
      if (!target) return unresolved(dotted !== undefined ? `module ${dotted} not found in the project` : 'module path unresolved');
      const callback = register && this.lazyCallable(register);
      const params = callback ? children(field(callback.node, 'parameters')).map(parameterName) : [];
      if (!callback || params.length < 2 || params.slice(0, 2).some(param => !param)) return unresolved('registration callable unresolved');
      const lazy: Lazy = { prefixes: prefixes as string[], suffixes: suffixes as string[] };
      const at = site(call);
      const under = [...lazy.prefixes.length ? [`under ${lazy.prefixes.join(', ')}`] : [], ...lazy.suffixes.length ? [`ending in ${lazy.suffixes.join(', ')}`] : []];
      const note = `# registered lazily via ${at.file}:${at.line} ${entryLabel} (first request ${under.join(' or ')})`;
      this.lazyEntries.push(() => {
        this.module(target);
        const slot = slotOf(index);
        const steps = router.steps.length, issues = router.issues.length;
        const args = new Map<string, Ref | null>(params.map((param, position) => [param!, position === 0 ? app :
          position === 1 ? null : (fallback => fallback ? ref(callback.scope, fallback) : null)(field(children(field(callback.node, 'parameters'))[position], 'value'))]));
        const scope = this.modules.scope(callback.scope.module, callback.node, `${identity(call)}#lazy>${identity(callback)}`, callback.scope, args);
        scope.moduleArgs = new Map([[params[1]!, target]]);
        const saved = { gate: this.gate, assumptions: this.assumptions, module: this.activeModule };
        this.gate = undefined;
        this.assumptions = assumptions;
        this.activeModule = callback.scope.module.file;
        this.lazyRun = true;
        try {
          this.scan(scope, field(callback.node, 'body')!, lazyConditional);
        } finally {
          this.gate = saved.gate;
          this.assumptions = saved.assumptions;
          this.activeModule = saved.module;
          this.lazyRun = false;
        }
        const added = router.steps.slice(steps);
        for (const step of added) {
          const owner = step.kind === 'route' ? step.route : step.kind === 'mount' ? step.mount : step.include;
          owner.lazy = lazy;
          owner.notes.push(note, ...rootNotes);
        }
        // An entry with a reserved slot goes right after the last step registered before the slot was reserved (after
        // entries placed there earlier, in registry order); any other entry stays after every eager registration.
        if (slot !== undefined && added.length) {
          const placed = this.slotted.get(router) ?? [];
          const position = slot + placed.filter(other => other.at <= slot).reduce((sum, other) => sum + other.count, 0);
          router.steps.splice(steps, added.length);
          router.steps.splice(position, 0, ...added);
          placed.push({ at: slot, count: added.length });
          this.slotted.set(router, placed);
        }
        if (!added.length || router.issues.length > issues) unresolved('registration unresolved');
      });
    });
  }

  // Slots reserved for registry entries in the app's route order: assignments to an `app.state` attribute an eager-wins
  // helper reads (see lazyModel), made while the app registers, of a mapping `{**<previous>, <entry>.<field>: <anchor>}`
  // (optionally wrapped in MappingProxyType or dict) with the entry selected from the registry by a literal (`next(f
  // for f in <registry> if f.name == name)`, name bound to "<name>") and the anchor the last route registered so far
  // (`app.router.routes[-1] if app.router.routes else None`). Maps entry indexes to the app's step count at the write.
  // A write that does not have this shape keeps the registry partial.
  private lazySlots(router: Router, registry: Ref, fields: { name: string; fallback?: Ref }[], attrs: Set<string>, label: string) {
    const slots = new Map<number, number>();
    const items = children(registry.node).map(item => this.lazyValues(ref(registry.scope, item), fields));
    for (const write of this.stateWrites.filter(write => write.router === router && attrs.has(write.attr))) {
      const { scope } = write.binding;
      const unresolved = () => this.issue(router.issues, `lazy feature registry of ${label} reserved slot unresolved`, write.binding);
      if (write.conditional) { unresolved(); continue; }
      let value = unwrap(field(write.binding.node, 'right'));
      if (value?.type === 'call' && argumentsOf(value).length === 1 && positional(value) &&
          (this.modules.external(ref(scope, callee(value)!)) === 'types.MappingProxyType' || callee(value)!.text === 'dict')) value = unwrap(positional(value));
      const pairs = value?.type === 'dictionary' ? children(value).filter(child => child.type !== 'dictionary_splat') : [];
      if (!pairs.length || pairs.some(pair => pair.type !== 'pair')) { unresolved(); continue; }
      for (const pair of pairs) {
        const key = unwrap(field(pair, 'key'));
        const selected = key?.type === 'attribute' && field(key, 'object')?.type === 'identifier' ? this.value(ref(scope, field(key, 'object')!)) : undefined;
        const generator = selected?.node.type === 'call' && callee(selected.node)?.text === 'next' ? field(selected.node, 'arguments') : undefined;
        const clauses = generator?.type === 'generator_expression' ? children(generator).filter(child => child.id !== field(generator, 'body')?.id) : [];
        const element = field(clauses[0], 'left')?.text;
        const source = clauses[0]?.type === 'for_in_clause' && this.value(ref(selected!.scope, field(clauses[0], 'right')!));
        const test = clauses[1]?.type === 'if_clause' ? unwrap(children(clauses[1])[0]) : undefined;
        const [lhs, rhs] = test?.type === 'comparison_operator' && /^[^=]*==[^=]*$/.test(test.text.slice(children(test)[0].endIndex - test.startIndex, children(test)[1].startIndex - test.startIndex)) ? children(test) : [];
        const byField = lhs?.type === 'attribute' && field(lhs, 'object')?.text === element ? field(lhs, 'attribute')!.text : undefined;
        const wanted = rhs && stringLiteral(this.value(ref(selected!.scope, rhs))?.node);
        const anchor = unwrap(field(pair, 'value'));
        let last = anchor && (anchor.type === 'identifier' ? this.value(ref(scope, anchor))?.node : anchor);
        if (last?.type === 'conditional_expression' && children(last)[2]?.type === 'none') last = unwrap(children(last)[0]);
        const tail = last?.type === 'subscript' && field(last, 'subscript')?.text.replace(/\s+/g, '') === '-1' ? unwrap(field(last, 'value')) : undefined;
        const routes = tail?.type === 'attribute' && field(tail, 'attribute')?.text === 'routes' ? unwrap(field(tail, 'object')) : undefined;
        const owner = routes?.type === 'attribute' && field(routes, 'attribute')?.text === 'router' ? this.router(ref(scope, field(routes, 'object')!)) : undefined;
        const matches = byField && wanted !== undefined ? items.flatMap((values, index) => {
          const resolved = values?.get(byField) && this.value(values.get(byField)!);
          return resolved && stringLiteral(resolved.node) === wanted ? [index] : [];
        }) : [];
        if (!source || source.node.id !== registry.node.id || clauses.length !== 2 || matches.length !== 1 || owner !== router) { unresolved(); continue; }
        slots.set(matches[0], write.at);
      }
    }
    return slots;
  }

  // The fields a registry loader reads from an entry: `importlib.import_module(<entry>.<field>)` (also handed to an
  // executor or partial with the field: `run_in_executor(None, importlib.import_module, <entry>.<field>)`) and the
  // callable fields it calls with two arguments (`<entry>.<field>(app, module)`). Undefined without both.
  private lazyLoader(scope: Scope) {
    const imports = new Set<string>(), calls = new Set<string>();
    const importer = (node: PyNode | undefined) => !!node && this.modules.external(ref(scope, node)) === 'importlib.import_module';
    for (const node of scope.module.tree.rootNode.descendantsOfType('call')) {
      if (!node) continue;
      const fn = callee(node);
      const args = argumentsOf(node);
      if (importer(fn) || args.some(arg => arg.type !== 'keyword_argument' && importer(arg))) {
        for (const arg of args) {
          const value = unwrap(arg.type === 'keyword_argument' ? field(arg, 'value') : arg);
          if (value?.type === 'attribute' && field(value, 'object')?.type === 'identifier') imports.add(field(value, 'attribute')!.text);
        }
      }
      if (fn?.type === 'attribute' && field(fn, 'object')?.type === 'identifier' && args.length === 2 &&
          args.every(arg => arg.type !== 'keyword_argument' && !arg.type.endsWith('_splat'))) calls.add(field(fn, 'attribute')!.text);
    }
    return imports.size && calls.size ? { imports, calls } : undefined;
  }

  // The fields of a registry entry class in constructor order, with their defaults: a dataclass or NamedTuple's annotated
  // class attributes (ClassVar ones excluded), else the parameters of a plain class's __init__.
  private lazyFields(cls: Ref): { name: string; fallback?: Ref }[] | undefined {
    const decorators = cls.node.parent?.type === 'decorated_definition' ? children(cls.node.parent).filter(node => node.type === 'decorator') : [];
    const dataclass = decorators.some(decorator => {
      const expression = children(decorator)[0];
      const target = expression?.type === 'call' ? callee(expression) : expression;
      return !!target && this.modules.external(ref(cls.scope, target)) === 'dataclasses.dataclass';
    });
    const tuple = children(field(cls.node, 'superclasses')).some(base => /^typing(?:_extensions)?\.NamedTuple$/.test(this.modules.external(ref(cls.scope, base)) ?? ''));
    if (dataclass || tuple) {
      return statements(cls.node).flatMap(statement => {
        const node = statement.type === 'expression_statement' ? children(statement)[0] : undefined;
        const left = node?.type === 'assignment' ? field(node, 'left') : undefined;
        const type = node && field(node, 'type');
        if (left?.type !== 'identifier' || !type || /^(?:\w+\.)?ClassVar\b/.test(type.text)) return [];
        const right = field(node!, 'right');
        return [{ name: left.text, fallback: right ? ref(cls.scope, right) : undefined }];
      });
    }
    const init = statements(cls.node).map(definition).find(node => node.type === 'function_definition' && nameOf(node) === '__init__');
    if (!init || decorators.length) return;
    const { named, star, doubleStar, supported } = parameters(init);
    if (!supported || star || doubleStar) return;
    return named.map(param => ({ name: param.name, fallback: param.fallback && ref(cls.scope, param.fallback) }));
  }

  // The loader's path, from the middleware's methods (__init__ included) following calls to (or functions handed to)
  // its other methods and the module's functions, and what the registry model takes from it:
  // - `gate`: the first condition that is not accounted for. Accounted for: the entry's path test
  //   (`<entry>.matches(path)`), the ASGI scope type (`scope["type"] == "http"`), "already loaded" bookkeeping (`<x> in
  //   <loaded>`, `len(<loaded>) < len(<entries>)`, with <loaded> a set the loader adds to or one kept on `app.state`,
  //   directly or through a property or helper returning it), combined with and/or/not; an `app.state` initialisation
  //   (`if not hasattr(<app>.state, "<attr>"):` assigning only empty containers to `<app>.state` attributes); a
  //   root-path strip of the request path (`if root and path.startswith(root + "/"): path = path[len(root):]`); a
  //   filter of the route table (`r for r in app.router.routes if ...`) and an "eager route wins" helper (see
  //   eagerWins). Anything else (a feature flag, a setting, a license check) may skip an entry's registration, so the
  //   routes it would register are not certain to exist. The first matching request finds the loaded set empty and no
  //   lock held, so the bookkeeping never skips its entry.
  // - `rewrites`: route-table rewrites by a helper after registration (`app.router.routes[:] = helper(...)`); the helper
  //   body is not followed.
  // - `slots`: the `app.state` attributes the eager-wins helpers read (where reserved slots are kept, see lazySlots).
  // - `roots`: the expressions (with their scope) a stripped root path comes from in __init__ (`self._root =
  //   get_root_path().rstrip("/")`).
  private lazyModel(middleware: Ref, matchers: Set<string>) {
    const module = middleware.scope.module;
    const functions = new Map<string, PyNode>(), methods = new Map<string, PyNode>();
    for (const node of statements(module.tree.rootNode).map(definition)) if (node.type === 'function_definition') functions.set(nameOf(node), node);
    for (const node of statements(middleware.node).map(definition)) if (node.type === 'function_definition') methods.set(nameOf(node), node);
    const tableOf = (node: PyNode | undefined) => {
      node = unwrap(node?.type === 'subscript' ? field(node, 'value') : node);
      return node?.type === 'attribute' && field(node, 'attribute')?.text === 'routes';
    };
    const rewrites: PyNode[] = [], helpers = new Set<number>();
    const slots = new Set<string>();
    // __init__ included: a startup filter of the entries (`tuple(f for f in features if f.enabled)`) skips some.
    const pending = [...methods.values()];
    const seen = new Set<number>();
    for (let index = 0; index < pending.length; index++) {
      const fn = pending[index];
      if (seen.has(fn.id)) continue;
      seen.add(fn.id);
      for (const node of descendants(fn)) {
        if (node.type === 'assignment' && tableOf(field(node, 'left')) && unwrap(field(node, 'right'))?.type === 'call') rewrites.push(node);
        if (node.type === 'identifier' && functions.has(node.text) && node.parent?.type !== 'function_definition') {
          const call = node.parent?.type === 'call' && callee(node.parent)?.id === node.id ? node.parent : undefined;
          const assignment = call?.parent?.type === 'assignment' ? call.parent : undefined;
          if (assignment && field(assignment, 'right')?.id === call!.id && tableOf(field(assignment, 'left'))) continue;
          const helper = functions.get(node.text)!;
          if (call && this.eagerWins(helper, tableOf)) {
            helpers.add(helper.id);
            for (const text of this.functionChain(helper, functions).map(fn => fn.text)) {
              for (const match of text.matchAll(/\.state\.(\w+)|getattr\(\s*[\w.]+\.state\s*,\s*(['"])(\w+)\2/g)) slots.add(match[1] ?? match[3]);
            }
            continue;
          }
          pending.push(helper);
        }
        if (node.type === 'attribute' && field(node, 'object')?.text === 'self' && methods.has(field(node, 'attribute')!.text)) pending.push(methods.get(field(node, 'attribute')!.text)!);
      }
    }
    const reached = pending.filter((fn, index) => pending.findIndex(other => other.id === fn.id) === index);
    const mutated = (target: string) => {
      const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = new RegExp(`${escaped}\\s*(?:\\.\\s*(?:add|append|update|setdefault)\\s*\\(|\\[[^\\]]*\\]\\s*=(?!=))`);
      return reached.some(fn => pattern.test(fn.text));
    };
    const empty = (node: PyNode | undefined) => {
      node = unwrap(node);
      if (!node) return false;
      if (['list', 'dictionary', 'set', 'tuple'].includes(node.type)) return !children(node).length;
      const fn = node.type === 'call' ? callee(node) : undefined;
      const name = fn?.type === 'identifier' ? fn.text : fn?.type === 'subscript' ? field(fn, 'value')?.text : fn?.type === 'generic_type' ? children(fn)[0]?.text : undefined;
      return !!name && /^(?:set|dict|list|tuple)$/.test(name) && !argumentsOf(node).length && !functions.has(name);
    };
    // `<x>.state.<attr>` whose every assignment in the module is an empty container.
    const stateSet = (node: PyNode) => {
      const object = field(node, 'object');
      if (node.type !== 'attribute' || object?.type !== 'attribute' || field(object, 'attribute')?.text !== 'state') return false;
      const attr = field(node, 'attribute')!.text;
      return [...descendants(module.tree.rootNode)].every(other => other.type !== 'assignment' || (left => left?.type !== 'attribute' ||
        field(left, 'attribute')?.text !== attr || !/\.state$/.test(field(left, 'object')?.text ?? '') || empty(field(other, 'right')))(field(other, 'left')));
    };
    const enclosing = (node: PyNode) => {
      let fn: PyNode | null = node;
      while (fn && fn.type !== 'function_definition') fn = fn.parent;
      return fn ?? undefined;
    };
    const returned = (fn: PyNode) => [...returns(field(fn, 'body')!)].map(node => children(node)[0]);
    const loaded = (node: PyNode | undefined, depth = 0): boolean => {
      node = unwrap(node);
      if (!node || depth > 6) return false;
      if (node.type === 'attribute' && stateSet(node)) return true;
      if ((node.type === 'identifier' || node.type === 'attribute' && field(node, 'object')?.text === 'self') && mutated(node.text)) return true;
      if (node.type === 'attribute' && field(node, 'object')?.text === 'self') {
        const method = methods.get(field(node, 'attribute')!.text);
        const property = method?.parent?.type === 'decorated_definition' && children(method.parent).some(child => child.type === 'decorator' && child.text === '@property');
        return !!method && property && returned(method).every(value => loaded(value, depth + 1)) && returned(method).length > 0;
      }
      if (node.type === 'call' && callee(node)?.type === 'identifier' && functions.has(callee(node)!.text)) {
        const fn = functions.get(callee(node)!.text)!;
        return returned(fn).length > 0 && returned(fn).every(value => loaded(value, depth + 1));
      }
      if (node.type === 'identifier') {
        const fn = enclosing(node);
        const bound = fn ? [...descendants(fn)].filter(other => other.type === 'assignment' && field(other, 'left')?.type === 'identifier' && field(other, 'left')!.text === node!.text) : [];
        return bound.length === 1 && loaded(field(bound[0], 'right'), depth + 1);
      }
      return false;
    };
    const lengthOf = (node: PyNode | undefined) => {
      node = unwrap(node);
      return node?.type === 'call' && callee(node)?.text === 'len' && argumentsOf(node).length === 1 ? unwrap(positional(node)) : undefined;
    };
    const accounted = (node: PyNode | undefined): boolean => {
      node = unwrap(node);
      if (!node) return false;
      if (node.type === 'boolean_operator') return accounted(field(node, 'left')) && accounted(field(node, 'right'));
      if (node.type === 'not_operator') return accounted(field(node, 'argument'));
      if (node.type === 'call') {
        const fn = callee(node);
        return matchers.has(field(fn, 'attribute')?.text ?? '') || fn?.type === 'identifier' && helpers.has(functions.get(fn.text)?.id ?? -1);
      }
      if (node.type !== 'comparison_operator') return false;
      const operands = children(node);
      if (operands.length !== 2) return false;
      const scopeType = (operand: PyNode) => /^\w+\s*(?:\[\s*(['"])type\1\s*\]|\.get\(\s*(['"])type\2\s*\))$/.test(operand.text);
      if (operands.some(scopeType)) return true;
      const operator = node.text.slice(operands[0].endIndex - node.startIndex, operands[1].startIndex - node.startIndex).trim().replace(/\s+/g, ' ');
      const counted = lengthOf(operands[0]);
      if (['<', '!='].includes(operator) && counted && lengthOf(operands[1])) return loaded(counted);
      return ['in', 'not in'].includes(operator) && loaded(operands[1]);
    };
    const plain = (node: PyNode) => !children(node).some(child => /^(?:elif|else)_clause$/.test(child.type));
    // `if not hasattr(<app>.state, "<attr>"):` (or `getattr(<app>.state, "<attr>", None) is None`) assigning only empty
    // containers to `<app>.state` attributes.
    const stateInit = (node: PyNode) => {
      const condition = unwrap(field(node, 'condition'));
      const probe = (call: PyNode | undefined, name: string) => call?.type === 'call' && callee(call)?.text === name && !functions.has(name) &&
        /\.state$/.test(unwrap(positional(call))?.text ?? '') && stringLiteral(unwrap(positional(call, 1))) !== undefined;
      const missing = condition?.type === 'not_operator' && (probe(unwrap(field(condition, 'argument')), 'hasattr') || probe(unwrap(field(condition, 'argument')), 'getattr')) ||
        condition?.type === 'comparison_operator' && probe(unwrap(children(condition)[0]), 'getattr') && /\bis\s+None$/.test(condition.text);
      const body = statements(field(node, 'consequence')!);
      return missing && plain(node) && body.length > 0 && body.every(statement => {
        const assignment = statement.type === 'expression_statement' ? children(statement)[0] : undefined;
        const left = assignment?.type === 'assignment' ? field(assignment, 'left') : undefined;
        return left?.type === 'attribute' && /\.state$/.test(field(left, 'object')?.text ?? '') && empty(field(assignment!, 'right'));
      });
    };
    // `if root and path.startswith(root + "/"): path = path[len(root):]` (the `root and` and the `+ "/"` optional).
    const roots: { node: PyNode; fn: PyNode }[] = [];
    const rootStrip = (node: PyNode) => {
      const condition = unwrap(field(node, 'condition'));
      const test = unwrap(condition?.type === 'boolean_operator' && field(condition, 'operator')?.text === 'and' ? field(condition, 'right') : condition);
      const fn = test?.type === 'call' ? callee(test) : undefined;
      if (field(fn, 'attribute')?.text !== 'startswith' || argumentsOf(test!).length !== 1) return false;
      const path = field(fn, 'object')!.text;
      const argument = unwrap(positional(test!));
      const root = unwrap(argument?.type === 'binary_operator' && stringLiteral(unwrap(field(argument, 'right'))) === '/' ? field(argument, 'left') : argument);
      if (!root || !/^[\w.]+$/.test(root.text) || condition?.type === 'boolean_operator' && unwrap(field(condition, 'left'))?.text !== root.text) return false;
      const body = statements(field(node, 'consequence')!);
      const assignment = body.length === 1 && body[0].type === 'expression_statement' ? children(body[0])[0] : undefined;
      const right = assignment?.type === 'assignment' ? unwrap(field(assignment, 'right')) : undefined;
      if (!plain(node) || field(assignment!, 'left')?.text !== path || right?.type !== 'subscript' ||
          right.text.replace(/\s+/g, '') !== `${path}[len(${root.text}):]`) return false;
      roots.push({ node: root, fn: enclosing(node)! });
      return true;
    };
    let gate: PyNode | undefined;
    search: for (const fn of reached) {
      for (const node of descendants(fn)) {
        if (node.type === 'if_statement' && (stateInit(node) || rootStrip(node))) continue;
        if (node.type === 'if_clause') {
          const source = children(node.parent ?? undefined).find(child => child.type === 'for_in_clause');
          if (source && tableOf(field(source, 'right'))) continue;
        }
        const condition = ['if_statement', 'elif_clause', 'while_statement'].includes(node.type) ? field(node, 'condition') ?? node :
          node.type === 'conditional_expression' ? children(node)[1] ?? node :
          node.type === 'if_clause' ? children(node)[0] ?? node :
          node.type === 'boolean_operator' && node.parent?.type === 'expression_statement' ? node : undefined;
        if (condition && !accounted(condition)) {
          gate = condition;
          break search;
        }
      }
    }
    return { gate, rewrites, slots, roots };
  }

  // The module functions `fn` reaches by name (itself included).
  private functionChain(fn: PyNode, functions: Map<string, PyNode>) {
    const chain = [fn];
    for (let index = 0; index < chain.length; index++) {
      for (const node of descendants(chain[index])) {
        const next = node.type === 'identifier' ? functions.get(node.text) : undefined;
        if (next && !chain.includes(next)) chain.push(next);
      }
    }
    return chain;
  }

  // An "eager route wins" helper: it returns whether a route ahead of a position in the app's route table fully
  // matches the request, `return any(<r>.matches(<scope>)[0] is Match.FULL for <r> in <app>.router.routes[:<slot>])`
  // (the slice possibly bound to a name first), with only name bindings and `if ...: return False` before it.
  private eagerWins(fn: PyNode, tableOf: (node: PyNode | undefined) => boolean) {
    const body = statements(field(fn, 'body')!);
    const last = body.at(-1);
    const bindings = new Map<string, PyNode>();
    for (const statement of body.slice(0, -1)) {
      const first = statement.type === 'expression_statement' ? children(statement)[0] : undefined;
      if (first?.type === 'string') continue;
      if (first?.type === 'assignment' && field(first, 'left')?.type === 'identifier' && field(first, 'right')) {
        bindings.set(field(first, 'left')!.text, field(first, 'right')!);
        continue;
      }
      const branch = statement.type === 'if_statement' && !children(statement).some(child => /^(?:elif|else)_clause$/.test(child.type)) ?
        statements(field(statement, 'consequence')!) : [];
      if (branch.length === 1 && branch[0].type === 'return_statement' && unwrap(children(branch[0])[0])?.type === 'false') continue;
      return false;
    }
    const value = last?.type === 'return_statement' ? unwrap(children(last)[0]) : undefined;
    const generator = value?.type === 'call' && callee(value)?.text === 'any' ? field(value, 'arguments') : undefined;
    if (generator?.type !== 'generator_expression') return false;
    const clauses = children(generator).filter(child => child.id !== field(generator, 'body')?.id);
    const test = unwrap(field(generator, 'body'));
    if (clauses.length !== 1 || clauses[0].type !== 'for_in_clause' || test?.type !== 'comparison_operator') return false;
    const element = field(clauses[0], 'left')?.text;
    const [matched, full] = children(test);
    const operator = test.text.slice(matched.endIndex - test.startIndex, full.startIndex - test.startIndex).trim();
    const call = matched?.type === 'subscript' ? unwrap(field(matched, 'value')) : undefined;
    const method = call?.type === 'call' ? callee(call) : undefined;
    if (!['is', '=='].includes(operator) || !/(?:^|\.)Match\.FULL$/.test(full.text) || field(matched, 'subscript')?.text !== '0' ||
        field(method, 'attribute')?.text !== 'matches' || field(method, 'object')?.text !== element) return false;
    let source = unwrap(field(clauses[0], 'right'));
    if (source?.type === 'identifier') source = unwrap(bindings.get(source.text));
    return source?.type === 'subscript' && tableOf(field(source, 'value')) && /^\[\s*:/.test(source.text.slice(field(source, 'value')!.endIndex - source.startIndex));
  }

  // The fields an entry class matches request paths with. A method testing paths must be exactly `return <test> or
  // <test> ...` with each test `<path>.startswith(self.<field>)` (prefixes), `.endswith(...)` (suffixes), or the same
  // over each element (`any(path.startswith(p) for p in self.<field>)`). Any other shape (an exact-path `in` test, a
  // negated or `and`-ed test, an exclusion list, statements before the return) leaves the matching undefined.
  private lazyMatching(cls: Ref) {
    const prefixes = new Set<string>(), suffixes = new Set<string>(), methods = new Set<string>();
    const tests = (node: PyNode): boolean => node.type === 'call' && ['startswith', 'endswith'].includes(field(callee(node), 'attribute')?.text ?? '');
    for (const method of statements(cls.node).map(definition)) {
      if (method.type !== 'function_definition' || ![...method.descendantsOfType('call')].some(node => !!node && tests(node))) continue;
      const params = children(field(method, 'parameters')).map(parameterName);
      const path = params[1];
      const body = statements(method).filter(node => !(node.type === 'expression_statement' && children(node)[0]?.type === 'string'));
      if (!path || body.length !== 1 || body[0].type !== 'return_statement') return;
      methods.add(nameOf(method));
      const terms: PyNode[] = [];
      const split = (node: PyNode | undefined): boolean => {
        node = unwrap(node);
        if (!node) return false;
        if (node.type === 'boolean_operator') return field(node, 'operator')?.text === 'or' && split(field(node, 'left')) && split(field(node, 'right'));
        terms.push(node);
        return true;
      };
      if (!split(children(body[0])[0])) return;
      for (const term of terms) {
        let test = term, element: string | undefined, source: PyNode | undefined;
        if (term.type === 'call' && callee(term)?.type === 'identifier' && callee(term)!.text === 'any') {
          const generator = field(term, 'arguments');
          const clauses = generator?.type === 'generator_expression' ? children(generator).filter(child => child.id !== field(generator, 'body')?.id) : [];
          const body = generator?.type === 'generator_expression' ? unwrap(field(generator, 'body')) : undefined;
          if (!body || clauses.length !== 1 || clauses[0].type !== 'for_in_clause' || field(clauses[0], 'left')?.type !== 'identifier') return;
          test = body;
          element = field(clauses[0], 'left')!.text;
          source = unwrap(field(clauses[0], 'right'));
        }
        if (!tests(test) || field(callee(test), 'object')?.text !== path || argumentsOf(test).length !== 1) return;
        const argument = unwrap(positional(test));
        if (element !== undefined ? argument?.type !== 'identifier' || argument.text !== element : !(source = argument)) return;
        if (source?.type !== 'attribute' || field(source, 'object')?.text !== params[0]) return;
        (field(callee(test), 'attribute')!.text === 'startswith' ? prefixes : suffixes).add(field(source, 'attribute')!.text);
      }
    }
    return prefixes.size ? { prefixes, suffixes, methods } : undefined;
  }

  // The value of each field of an entry built by `call`: its argument, else the field default (`field(default=...)` or
  // `field(default_factory=lambda: ...)` of a dataclass). Undefined when an argument cannot be bound.
  private lazyValues(call: Ref, fields: { name: string; fallback?: Ref }[]) {
    const values = new Map<string, Ref>();
    const args = argumentsOf(call.node);
    if (args.some(arg => arg.type.endsWith('_splat'))) return;
    const positionals = args.filter(arg => arg.type !== 'keyword_argument');
    if (positionals.length > fields.length) return;
    positionals.forEach((arg, index) => values.set(fields[index].name, ref(call.scope, arg)));
    for (const arg of args.filter(arg => arg.type === 'keyword_argument')) {
      const value = field(arg, 'value');
      if (!value || values.has(nameOf(arg)) || !fields.some(item => item.name === nameOf(arg))) return;
      values.set(nameOf(arg), ref(call.scope, value));
    }
    for (const { name, fallback } of fields) {
      if (values.has(name) || !fallback) continue;
      const node = unwrap(fallback.node);
      if (node?.type === 'call' && this.modules.constructorName(ref(fallback.scope, node)) === 'dataclasses.field') {
        const plain = keyword(node, 'default');
        const factory = unwrap(keyword(node, 'default_factory'));
        const body = factory?.type === 'lambda' && !children(field(factory, 'parameters')).length ? field(factory, 'body') : undefined;
        if (plain) values.set(name, ref(fallback.scope, plain));
        else if (body) values.set(name, ref(fallback.scope, body));
      } else values.set(name, fallback);
    }
    return values;
  }

  // The function a registration callable value stands for: a project function, or the inner function a factory call
  // returns (`_include_router("router")` returning its nested `_register`), with the factory's arguments bound.
  private lazyCallable(value: Ref): Ref | undefined {
    const node = unwrap(value.node);
    if (node?.type === 'call') {
      const factory = this.value(ref(value.scope, callee(node)!));
      const local = factory?.node.type === 'function_definition' ? bindFunction(this.modules, factory, ref(value.scope, node)) : undefined;
      const body = factory && field(factory.node, 'body');
      const last = factory && statements(factory.node).at(-1);
      const returned = last?.type === 'return_statement' ? unwrap(children(last)[0]) : undefined;
      if (!local || !body || returned?.type !== 'identifier' || [...returns(body)].length !== 1) return;
      const inner = this.value(ref(local, returned));
      return inner?.node.type === 'function_definition' ? inner : undefined;
    }
    const fn = node && this.value(ref(value.scope, node));
    return fn?.node.type === 'function_definition' ? fn : undefined;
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
    if (router.app && keyword(binding.node, 'route_class')) this.issue(router.issues, 'custom route class unresolved', binding);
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
    this.applyGuard(entry.notes, entry.issues);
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
    router.steps.push({ kind: 'mount', mount: entry });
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
    // In a lazy registration callable, a registration factory called in place (`_include_router()(app, module)`) runs
    // the function the factory returns.
    const target = this.lazyRun && unwrap(fn)?.type === 'call' ? this.lazyCallable(ref(binding.scope, fn!)) : this.value(fn && ref(binding.scope, fn));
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
    const registers = targets.length > 0 || this.registers(local, body, new Set(), cut, new Set([key]), true);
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
  private registers(scope: Scope, body: PyNode, seen: Set<string>, cut: { hit: boolean }, path: Set<string>, allowImports = false): boolean {
    return [...executed(body)].some(node => {
      if (allowImports && (node.type === 'import_statement' || node.type === 'import_from_statement') &&
          importDependencies(scope.module.file, statementImports(node), file => this.modules.modules.has(file)).length) return true;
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
      return !!local && !!inner && this.registers(local, inner, seen, cut, new Set(path).add(identity(target)), allowImports);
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
        if (target.node.type === 'function_definition' && !target.scope.parent) this.module(target.scope);
        const returnedValue = returned && ref(local, returned);
        const result = this.router(returnedValue);
        if (!result && !branches.length && returned?.type === 'identifier' &&
            !body.some(statement => children(statement)[0]?.type === 'assignment')) return;
        if (result) this.routers.set(key, result);
        if (target.node.type !== 'lambda' && !this.evaluatedCalls.has(key)) {
          this.evaluatedCalls.add(key);
          this.factoryScopes.add(local);
          this.withoutGuard(() => this.scan(local, bodyNode, false));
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
    // An APIRouter subclass: the keyword arguments its __init__ chain passes to APIRouter.__init__.
    const subclass = target?.node.type === 'class_definition' ? this.routerSubclass(target, resolved) : undefined;
    const name = subclass ? 'fastapi.routing.APIRouter' : this.modules.constructorName(resolved);
    if (!name || !appConstructor.test(name) && !routerConstructor.test(name)) return;
    const issues: BackendIssue[] = [...subclass?.issues ?? []];
    const notes: string[] = [...subclass?.notes ?? []];
    const app = appConstructor.test(name);
    const option = (option: string) => {
      if (subclass) return subclass.options?.get(option);
      const node = keyword(resolved.node, option);
      return node && ref(resolved.scope, node);
    };
    // A subclass whose __init__ is not followed may pass any prefix.
    const prefix = subclass && !subclass.options ? '/<?>' : this.path(option('prefix'), issues, notes, 'prefix');
    const dependencies = subclass ? dependencyList(this.modules, option('dependencies'), 'router', (reason, at) => issues.push({ ...at, reason }), true) :
      this.dependencies(resolved, app ? 'app' : 'router', issues);
    const router: Router = { app, starlette: name.startsWith('starlette.'), binding: resolved, prefix,
      override: this.settingsPrefix(notes, 0, resolved),
      dependencies, routes: [], mounts: [], steps: [], middleware: [], issues, notes, docs: [] };
    this.routers.set(key, router);
    // The constructor's own routes belong to the router wherever it is first read, not to the caller's gate.
    this.withoutGuard(() => {
      if (!subclass) this.constructorOptions(router);
      else {
        const routes = option('routes');
        if (routes) this.constructorRoutes(router, routes);
      }
      const routeClass = !app ? option('route_class') : undefined;
      if (routeClass) router.routeClass = this.routeClass(routeClass, 'router', router.issues);
    });
    return router;
  }

  // Whether a class derives from fastapi APIRouter through classes of the project (at most 12 deep).
  private derivesRouter(cls: Ref, depth = 0): boolean {
    if (depth >= 12) return false;
    return children(field(cls.node, 'superclasses')).filter(base => base.type !== 'keyword_argument').some(base => {
      const value = this.modules.resolve(ref(cls.scope, base));
      return !!value && ('external' in value ? routerConstructor.test(value.external) :
        'node' in value && value.node.type === 'class_definition' && this.derivesRouter(value, depth + 1));
    });
  }

  // A call of an APIRouter subclass (`AuthedRouter(prefix="/x")`): the keyword arguments APIRouter.__init__ receives,
  // following each class from the called one up to APIRouter. A class without __init__ passes the call on; one whose
  // __init__ only calls `super().__init__(...)` passes those arguments, with its parameters bound to the call (`**kw`
  // forwards the keywords no parameter takes, so a keyword both written there and given by the caller is a TypeError).
  // Class attributes APIRouter.__init__ assigns on the instance (route_class, dependencies, ...) are never read. `options`
  // is undefined when an __init__ is not followed; other members are partials on every route of the router.
  // Undefined when the class does not derive from APIRouter.
  private routerSubclass(cls: Ref, call: Ref): { options?: Map<string, Ref>; issues: BackendIssue[]; notes: string[] } | undefined {
    if (!this.derivesRouter(cls)) return;
    const issues: BackendIssue[] = [];
    const notes: string[] = [];
    const label = nameOf(cls.node);
    let args: CallArguments | undefined = { positional: [], keywords: new Map() };
    for (const arg of argumentsOf(call.node)) {
      if (arg.type === 'keyword_argument') {
        const value = field(arg, 'value');
        if (value) args.keywords.set(nameOf(arg), ref(call.scope, value));
      } else if (arg.type.endsWith('_splat')) {
        this.issue(issues, 'router constructor arguments unresolved', ref(call.scope, arg));
        return { issues, notes };
      } else args.positional.push(ref(call.scope, arg));
    }
    let current: Ref | undefined = cls;
    for (let depth = 0; current && depth < 12; depth++) {
      const bases: PyNode[] = children(field(current.node, 'superclasses')).filter(base => base.type !== 'keyword_argument');
      const base: Value | undefined = bases.length === 1 ? this.modules.resolve(ref(current.scope, bases[0])) : undefined;
      if (!base || !('external' in base && routerConstructor.test(base.external) || 'node' in base && base.node.type === 'class_definition')) {
        this.issue(issues, `APIRouter subclass ${nameOf(current.node)} bases not resolved`, current);
        return { issues, notes };
      }
      const name = nameOf(current.node);
      let init: Ref | undefined;
      for (const statement of statements(current.node)) {
        const node = statement.type === 'expression_statement' ? children(statement)[0] : statement;
        if (statement.type === 'pass_statement' || node?.type === 'string') continue;
        const left = node?.type === 'assignment' ? field(node, 'left') : undefined;
        if (left?.type === 'identifier' && routerInstanceAttributes.has(left.text)) {
          const at = site(ref(current.scope, statement));
          notes.push(`# not shown: class attribute ${name}.${left.text} (${at.file}:${at.line}), replaced by APIRouter.__init__`);
        } else if (statement.type === 'function_definition' && nameOf(statement) === '__init__') init = ref(current.scope, statement);
        else {
          const member = statement.type === 'function_definition' ? nameOf(statement) : left?.text ?? definition(statement).type;
          this.issue(issues, `APIRouter subclass member ${name}.${member} not resolved`, ref(current.scope, statement));
        }
      }
      if (init) {
        args = this.forwarded(init, args, 'node' in base ? base : undefined, call);
        if (!args) {
          this.issue(issues, `APIRouter subclass ${name}.__init__ not resolved`, init);
          return { issues, notes };
        }
      }
      current = 'node' in base ? base : undefined;
    }
    if (current) {
      this.issue(issues, `APIRouter subclass ${label} depth exceeded`, cls);
      return { issues, notes };
    }
    // APIRouter.__init__ takes keyword arguments only.
    if (args.positional.length) {
      this.issue(issues, `APIRouter subclass ${label} call arguments unresolved`, call);
      return { issues, notes };
    }
    return { options: args.keywords, issues, notes };
  }

  // The arguments an `__init__` whose body only calls `super().__init__(...)` (or `Base.__init__(self, ...)`) passes on,
  // with its parameters bound to `args`. Undefined for any other body or binding Python would reject.
  private forwarded(init: Ref, args: CallArguments, base: Ref | undefined, call: Ref): CallArguments | undefined {
    const body = statements(init.node).filter(statement => !(statement.type === 'expression_statement' && children(statement)[0]?.type === 'string'));
    const node = body.length === 1 && body[0].type === 'expression_statement' ? children(body[0])[0] : undefined;
    const fn = node?.type === 'call' ? callee(node) : undefined;
    const object = field(fn, 'object');
    const { named, star, doubleStar, self, supported } = parameters(init.node);
    if (!node || fn?.type !== 'attribute' || field(fn, 'attribute')?.text !== '__init__' || !object || !supported) return;
    const parent = object.type === 'call' && callee(object)?.text === 'super' && this.modules.resolve(ref(init.scope, callee(object)!)) === undefined;
    const explicit = object.type !== 'call' && this.modules.resolve(ref(init.scope, object));
    const direct = explicit && ('node' in explicit ? base && explicit.node.id === base.node.id : 'external' in explicit && routerConstructor.test(explicit.external));
    const passed = argumentsOf(node);
    if (!parent && !(direct && passed[0]?.type === 'identifier' && passed[0].text === self)) return;
    // Bind the call to the parameters.
    const bound = new Map<string, Ref | null>([[self!, null]]);
    const extraPositional: Ref[] = [];
    const extraKeywords = new Map<string, Ref>();
    const positional = named.filter(param => !param.keywordOnly);
    args.positional.forEach((value, index) => {
      if (index < positional.length) bound.set(positional[index].name, value);
      else extraPositional.push(value);
    });
    if (extraPositional.length && !star) return;
    for (const [key, value] of args.keywords) {
      if (bound.has(key)) return;
      if (named.some(param => param.name === key)) bound.set(key, value);
      else if (doubleStar) extraKeywords.set(key, value);
      else return;
    }
    for (const param of named) {
      if (bound.has(param.name)) continue;
      if (!param.fallback) return;
      bound.set(param.name, ref(init.scope, param.fallback));
    }
    if (star) bound.set(star, null);
    if (doubleStar) bound.set(doubleStar, null);
    const local = this.modules.scope(init.scope.module, init.node, identity(call) + '>' + identity(init), init.scope, bound);
    const next: CallArguments = { positional: [], keywords: new Map() };
    const put = (key: string, value: Ref) => {
      if (next.keywords.has(key)) return false;
      next.keywords.set(key, value);
      return true;
    };
    for (const arg of parent ? passed : passed.slice(1)) {
      const inner = children(arg).find(child => child.type === 'identifier');
      if (arg.type === 'keyword_argument') {
        const value = field(arg, 'value');
        if (!value || !put(nameOf(arg), ref(local, value))) return;
      } else if (arg.type === 'dictionary_splat') {
        if (!doubleStar || inner?.text !== doubleStar || children(arg).length !== 1) return;
        for (const [key, value] of extraKeywords) if (!put(key, value)) return;
      } else if (arg.type === 'list_splat') {
        if (!star || inner?.text !== star || children(arg).length !== 1) return;
        next.positional.push(...extraPositional);
      } else next.positional.push(ref(local, arg));
    }
    // A parameter read anywhere else in the body (reassigned, mutated) is not followed: the body is the one call.
    return next;
  }

  // The handler wrappers a route class adds. APIRoute.__init__ serves `request_response(self.get_route_handler())`, and
  // the inherited get_route_handler solves the dependencies and runs the endpoint, so a get_route_handler override that
  // calls the inherited one wraps all of them, inside every middleware. Each class from the given one up to fastapi
  // APIRoute adds one, most derived outermost. A class with any other member, several bases, or a get_route_handler that
  // does not call the inherited one is unresolved: a partial in `issues` and no layers.
  private routeClass(value: Ref, scope: 'router' | 'route', issues: BackendIssue[]): BackendLayer[] {
    const unresolved = () => {
      this.issue(issues, 'custom route class unresolved', value);
      return [];
    };
    const layers: BackendLayer[] = [];
    let current = this.modules.resolve(value);
    // The class the route is built with, as bound (a factory parameter shows the class passed to it).
    const used = current && 'node' in current && current.node.type === 'class_definition' ? nameOf(current.node) : value.node.text.replace(/\s+/g, ' ');
    for (let depth = 0; depth < 12; depth++) {
      if (!current) return unresolved();
      if ('external' in current) return /^fastapi\.routing\.APIRoute$/.test(current.external) ? layers : unresolved();
      if (!('node' in current) || current.node.type !== 'class_definition') return unresolved();
      const cls: Ref = current;
      const bases = children(field(cls.node, 'superclasses'));
      if (bases.length !== 1 || bases[0].type === 'keyword_argument') return unresolved();
      let handler: PyNode | undefined;
      for (const statement of statements(cls.node)) {
        const node = statement.type === 'expression_statement' ? children(statement)[0] : statement;
        if (statement.type === 'pass_statement' || node?.type === 'string') continue;
        if (statement.type !== 'function_definition' || nameOf(statement) !== 'get_route_handler') return unresolved();
        handler = statement;
      }
      if (handler) {
        const inherited = [...descendants(handler)].some(node => {
          if (node.type !== 'call') return false;
          const fn = callee(node);
          const object = field(fn, 'object');
          return fn?.type === 'attribute' && field(fn, 'attribute')?.text === 'get_route_handler' &&
            object?.type === 'call' && callee(object)?.text === 'super';
        });
        if (!inherited) return unresolved();
        const at = site(ref(cls.scope, handler));
        layers.push({ ...site(value), kind: 'route-middleware', name: nameOf(cls.node), scope,
          via: [`${scope === 'router' ? 'route_class' : 'route_class_override'}=${used}`, 'get_route_handler'], def: [at.file, at.line] });
      }
      current = this.modules.resolve(ref(cls.scope, bases[0]));
    }
    return unresolved();
  }

  // The function an endpoint decorator (`@deco` or a factory call `@deco(...)`) returns, when it is a local wrapper that
  // keeps the endpoint signature for FastAPI; otherwise why it is not followed. A decorator that hands the endpoint to a
  // helper (`return helper(fn, ...)`, possibly in another module) is followed to the wrapper the helper returns.
  private decoratorWrapper(expression: Ref): { wrapper: Ref; label: string } | string | undefined {
    const plain = (fn: Ref | undefined): fn is Ref => fn?.node.type === 'function_definition' && fn.node.parent?.type !== 'decorated_definition';
    // The value of a single return, as the last statement: an earlier (conditional) return may hand back something else.
    const returned = (fn: Ref) => {
      const returns = (node: PyNode): boolean => node.type === 'return_statement' ||
        !['function_definition', 'decorated_definition', 'class_definition', 'lambda'].includes(node.type) && children(node).some(returns);
      const body = statements(fn.node);
      const last = body.filter(node => node.type !== 'function_definition' && node.type !== 'decorated_definition').pop();
      const value = last?.type === 'return_statement' && body.filter(returns).length === 1 ? children(last)[0] : undefined;
      return value && ref(this.modules.scope(fn.scope.module, fn.node, identity(fn), fn.scope), value);
    };
    const returnedFunction = (fn: Ref | undefined) => {
      const value = plain(fn) ? returned(fn) : undefined;
      const local = value?.node.type === 'identifier' ? this.value(value) : undefined;
      return local?.node.type === 'function_definition' ? local : undefined;
    };
    const parameters = (fn: Ref) => children(field(fn.node, 'parameters'));
    const target = this.value(expression.node.type === 'call' ? ref(expression.scope, callee(expression.node)!) : expression);
    const decorator = expression.node.type === 'call' ? returnedFunction(target) : plain(target) ? target : undefined;
    const own = decorator && parameters(decorator).map(param =>
      param.type === 'identifier' ? param.text : param.type === 'typed_parameter' ? children(param).find(child => child.type === 'identifier')?.text : undefined);
    if (!decorator || own?.length !== 1 || !own[0]) return;
    // Follow helpers the endpoint is forwarded to: `return helper(fn, ...)` or `return helper(..., name=fn)` binds the
    // endpoint to one helper parameter. The forwarding function holds only that return (and a docstring).
    let owner = decorator, wrapped = own[0], wrapper: Ref | undefined;
    const helpers: string[] = [];
    for (let depth = 0; !wrapper; depth++) {
      const value = returned(owner);
      const local = value?.node.type === 'identifier' ? this.value(value) : undefined;
      if (local?.node.type === 'function_definition') { wrapper = local; break; }
      if (value?.node.type !== 'call' || depth >= 4) return;
      const helper = this.value(ref(value.scope, callee(value.node)!));
      const args = argumentsOf(value.node);
      const passed = args.filter(arg => unwrap(arg.type === 'keyword_argument' ? field(arg, 'value') : arg)?.text === wrapped);
      if (!plain(helper) || passed.length !== 1 || args.some(arg => arg.type.endsWith('_splat'))) return;
      if (statements(owner.node).some(node => node.type !== 'return_statement' && !(node.type === 'expression_statement' && children(node)[0]?.type === 'string'))) {
        return 'may change the endpoint signature';
      }
      const params = parameters(helper);
      const positionalParams = params.slice(0, (i => i < 0 ? params.length : i)(params.findIndex(param =>
        ['keyword_separator', 'list_splat_pattern', 'dictionary_splat_pattern'].includes(param.type)))).filter(param => param.type !== 'positional_separator');
      const keywordName = passed[0].type === 'keyword_argument' ? nameOf(passed[0]) : undefined;
      const param = keywordName ? params.find(param => !param.type.endsWith('_pattern') && parameterName(param) === keywordName) :
        positionalParams[args.filter(arg => arg.type !== 'keyword_argument').indexOf(passed[0])];
      const name = param && parameterName(param);
      if (!name) return;
      helpers.push(nameOf(helper.node));
      owner = helper;
      wrapped = name;
    }
    const ofWrapped = (call: PyNode | undefined) => call?.type === 'call' && unwrap(positional(call))?.text === wrapped;
    const marks = children(wrapper.node.parent ?? undefined).filter(node => node.type === 'decorator');
    const wraps = marks.length === 1 && ofWrapped(children(marks[0])[0]) &&
      this.modules.constructorName(ref(wrapper.scope, children(marks[0])[0])) === 'functools.wraps';
    // Only the wrapper definition, an exact signature copy, a docstring and the return: anything else (a replaced or
    // extended __signature__, another decorator on the wrapper) may change the parameters FastAPI reads.
    let copied = false, other = marks.length > 1 || marks.length === 1 && !wraps;
    const body = statements(owner.node);
    for (const node of body.slice(0, -1)) {
      const assign = children(node)[0];
      const left = assign?.type === 'assignment' ? field(assign, 'left') : undefined;
      const right = left && field(assign, 'right');
      if (definition(node).id === wrapper.node.id || node.type === 'expression_statement' && assign?.type === 'string') continue;
      if (left?.type === 'attribute' && field(left, 'object')?.text === nameOf(wrapper.node) && field(left, 'attribute')?.text === '__signature__' &&
        ofWrapped(right) && this.modules.constructorName(ref(owner.scope, right!)) === 'inspect.signature') copied = true;
      else other = true;
    }
    if (other) return 'may change the endpoint signature';
    if (!wraps && !copied) return 'does not preserve the endpoint signature';
    return { wrapper, label: [...helpers.slice(-1), nameOf(wrapper.node)].join('.') };
  }

  private register(router: Router, binding: Ref, operation: string, conditional: boolean, handler?: Ref, decorators?: PyNode[]) {
    const { node, scope } = binding;
    const registrationIssues: BackendIssue[] = [];
    if (routeOperations.has(operation) || ['include_router', 'add_middleware', 'middleware', 'mount'].includes(operation)) {
      const files = this.registrationFiles.get(router) ?? new Set<string>();
      if (!files.has(scope.module.file) && files.size === 1 && !this.lazyRun) {
        this.issue(router.issues, 'registration order across modules unresolved', binding);
      }
      // A lazy registration runs at request time from the registry's module: it says nothing about the order of the
      // app's own registrations, so it does not count as a registering module (a later module still does).
      if (!this.lazyRun) files.add(scope.module.file);
      this.registrationFiles.set(router, files);
    }
    if (conditional && !this.gate) this.issue(registrationIssues, 'conditional registration', binding);
    if (operation === 'include_router') {
      const receiver = positional(node) ?? keyword(node, 'router');
      const included = receiver && this.router(ref(scope, receiver));
      if (!included || included === router || included.app) {
        if (this.gate) this.applyGuard(router.notes, router.issues, true);
        else this.issue(router.issues, 'included router unresolved', binding);
        return;
      }
      const prefix = keyword(node, 'prefix');
      const issues: BackendIssue[] = [...registrationIssues];
      const notes: string[] = [];
      const path = this.path(prefix && ref(scope, prefix), issues, notes, 'prefix');
      const override = this.settingsPrefix(notes, 0, binding);
      const dependencies = this.dependencies(binding, 'router', issues);
      if (argumentsOf(node).some(arg => arg.type.endsWith('_splat'))) this.issue(issues, 'include_router arguments unresolved', binding);
      this.applyGuard(notes, issues);
      const callerModule = this.activeModule ?? scope.module.file;
      router.steps.push({
        kind: 'include', module: callerModule,
        include: { included, binding, conditional: conditional && !this.gate, path, override, dependencies, issues, notes,
          at: included.steps.length, issuesAt: included.issues.length, callerModule, off: this.gate }
      });
      return;
    }
    if (operation === 'mount' && router.app) {
      this.mount(router, binding, positional(node) ?? keyword(node, 'path'), positional(node, 1) ?? keyword(node, 'app'), conditional && !this.gate, registrationIssues);
      return;
    }
    if (['mount', 'add_middleware', 'middleware'].includes(operation)) this.pushIssues(router.issues, registrationIssues);
    // APIRouter.mount: whether include_router keeps the mount depends on the fastapi version.
    if (operation === 'mount') return this.issue(router.issues, 'mounted sub-application not indexed', binding);
    if (operation === 'add_middleware' || operation === 'middleware' && handler) {
      if (this.gate) {
        this.applyGuard(router.notes, router.issues, true);
        return;
      }
      if (operation === 'add_middleware') {
        const cls = positional(node) ?? keyword(node, 'middleware_class');
        this.middleware(binding, cls, argumentsOf(node).filter(arg => arg.id !== cls?.id && nameOf(arg) !== 'middleware_class'),
          'add_middleware', conditional, router);
        if (router.app && cls) this.lazyRegistry(router, binding, cls, conditional);
      } else {
        const mode = stringLiteral(positional(node) ?? keyword(node, 'middleware_type'));
        if (decorators?.length) this.issue(router.issues, 'middleware decorator unresolved', ref(handler!.scope, decorators[0]));
        if (mode !== 'http') this.issue(router.issues, 'middleware type unresolved', binding);
        else router.middleware.unshift({ ...site(binding), kind: 'middleware', name: nameOf(handler!.node), scope: 'app',
          via: ['middleware("http"); BaseHTTPMiddleware'], def: [site(handler!).file, site(handler!).line],
          flags: conditional ? ['cond'] : undefined });
      }
      this.applyGuard(router.notes, router.issues, true);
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
    const below = decorators ?? children(handler.node.parent ?? undefined)
      .filter(node => node.type === 'decorator' && !this.routeDecorators.has(identity(ref(handler.scope, node))));
    // The route registers what the decorators below it return. A wrapper that keeps the endpoint signature
    // (functools.wraps or a copied __signature__) leaves FastAPI reading the handler's parameters; it runs once the
    // dependencies are solved, outermost (topmost) first.
    const decoratorLayers: BackendLayer[] = [];
    const unknownDecorators: PyNode[] = [];
    for (const decorator of [...below].sort((a, b) => a.startIndex - b.startIndex)) {
      const expression = children(decorator)[0];
      const name = (callee(expression) ?? expression)?.text.replace(/\s+/g, ' ') ?? decorator.text;
      const followed = expression && this.decoratorWrapper(ref(handler.scope, expression));
      if (typeof followed === 'object') {
        const { wrapper, label } = followed;
        decoratorLayers.push({ ...site(ref(handler.scope, decorator)), kind: 'route-middleware', name: `decorator wrapper ${label}`,
          scope: 'route', via: [`@${expression!.text.replace(/\s+/g, ' ').slice(0, 60)}`], def: [site(wrapper).file, site(wrapper).line] });
        continue;
      }
      unknownDecorators.push(decorator);
      this.issue(issues, `endpoint decorator ${name} ${followed ?? 'not resolved'}`, ref(handler.scope, decorator));
    }
    const notes: string[] = [];
    this.applyGuard(notes, issues);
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
    // add_api_route / api_route build the route with `route_class_override or self.route_class`.
    const override = inject ? keyword(node, 'route_class_override') : undefined;
    const wrappers = !inject ? undefined : override ? this.routeClass(ref(scope, override), 'route', issues) : router.routeClass;
    const route: Route = { path: router.prefix + raw, ...looseRoute(router, '', raw, []), methods: methods.map(method => method ?? '*'), handler, binding,
      dependencies: inject ? [...router.dependencies, ...this.dependencies(binding, 'route', issues)] : [], inject, opaqueHandler: !!unknownDecorators.length,
      conditional: conditional && !this.gate, issues, notes,
      ...wrappers?.length ? { wrappers } : {}, ...decoratorLayers.length ? { decorators: decoratorLayers } : {}, ...this.gate ? { off: this.gate } : {} };
    router.routes.push(route);
    router.steps.push({ kind: 'route', route, module: this.activeModule ?? scope.module.file });
  }

  private mutation(binding: Ref, target: PyNode | undefined, conditional = false) {
    // `app.state` is Starlette's attribute bag: storing on it never changes routing. Assignments are kept for the lazy
    // registry model (a slot reserved in the route order, see lazySlots).
    for (let node = target, below: PyNode | undefined; node && ['attribute', 'subscript'].includes(node.type); below = node, node = field(node, 'object') ?? field(node, 'value')) {
      const owner = node.type === 'attribute' && field(node, 'attribute')?.text === 'state' ? this.router(ref(binding.scope, field(node, 'object')!)) : undefined;
      if (!owner?.app) continue;
      if (binding.node.type === 'assignment' && below?.type === 'attribute' && !this.gate) {
        this.stateWrites.push({ router: owner, attr: field(below, 'attribute')!.text, binding, at: owner.steps.length, conditional });
      }
      return;
    }
    // A rewrite of the app's route table by a helper (`app.router.routes = sort(app.router.routes)`, `app.routes[:] =
    // ...`): the order it leaves is not modeled; the registration order is kept with a partial.
    const table = unwrap(target?.type === 'subscript' ? field(target, 'value') : target);
    const owner = table?.type === 'attribute' && field(table, 'attribute')?.text === 'routes' ? (object => object?.type === 'attribute' &&
      field(object, 'attribute')?.text === 'router' ? this.router(ref(binding.scope, field(object, 'object')!)) :
      target?.type === 'subscript' && object ? this.router(ref(binding.scope, object)) : undefined)(field(table, 'object')) : undefined;
    const rewrite = binding.node.type === 'assignment' ? unwrap(field(binding.node, 'right')) : undefined;
    if (owner?.app && rewrite?.type === 'call' && callee(rewrite)) {
      if (this.gate) this.applyGuard(owner.notes, owner.issues, true);
      else this.issue(owner.issues, `route table reordered by ${callee(rewrite)!.text}`, binding);
      return;
    }
    while (target && ['attribute', 'subscript'].includes(target.type)) {
      const receiver = field(target, 'object') ?? field(target, 'value');
      const router = receiver && this.router(ref(binding.scope, receiver));
      // In a branch that does not run at the default config the mutation does not happen; its guard is recorded.
      if (router && this.gate) this.applyGuard(router.notes, router.issues, true);
      else if (router) this.issue(router.issues, `router mutation unresolved: ${target.text}`, binding);
      target = receiver;
    }
  }

  private scan(scope: Scope, container: PyNode, conditional: boolean, main = false) {
    const outer = this.gate, outerAssumptions = this.assumptions, outerDepth = this.branchDepth, outerConditional = this.bodyConditional;
    this.branchDepth = 0;
    this.bodyConditional = conditional;
    try {
      return this.scanStatements(scope, container, conditional, main);
    } finally {
      this.gate = outer;
      this.assumptions = outerAssumptions;
      this.branchDepth = outerDepth;
      this.bodyConditional = outerConditional;
    }
  }

  private scanIf(scope: Scope, entry: PyNode, conditional: boolean) {
    const outerGate = this.gate, outerAssumptions = this.assumptions, acc: GuardAssumption[] = [];
    const toGate = (g: GuardResult, inv: boolean, assumptions: GuardAssumption[]): Gate => ({ at: g.at, text: inv ? g.negatedText : g.text, env: g.env, detail: g.detail, assumptions });
    const branches = [{ cond: field(entry, 'condition'), block: field(entry, 'consequence') },
      ...children(entry).filter(c => /^(?:elif|else)_clause$/.test(c.type)).map(c => ({ cond: field(c, 'condition'), block: field(c, 'consequence') ?? field(c, 'body') }))];
    let taken = false, decided = true, mayReturn = false, mustReturn = false, hasReturn = false, returnGate: Gate | undefined, offGate: Gate | undefined;
    for (const branch of branches) {
      if (!branch.block) continue;
      let gate = outerGate, branchCond = conditional, takenGate: Gate | undefined;
      const guard = !offGate && branch.cond && decided ? this.guards.evaluate(scope, branch.cond) : undefined;
      if (offGate) gate = offGate;
      else if (branch.cond && decided && !guard) { decided = false; branchCond = true; }
      else if (guard) {
        acc.push(...guard.assumptions);
        const merged = [...outerAssumptions, ...acc];
        if (guard.value) { taken = true; offGate = takenGate = outerGate ?? toGate(guard, true, merged); }
        else gate = outerGate ?? toGate(guard, false, merged);
      } else if (decided) {
        taken = true;
        if (acc.length) takenGate = outerGate ?? { at: site(ref(scope, entry)), text: 'branch', env: acc.some(a => a.kind === 'env' || !!a.envFile), detail: '', assumptions: [...outerAssumptions, ...acc] };
      } else branchCond = true;
      this.gate = gate;
      this.assumptions = gate && gate !== outerGate ? gate.assumptions : [...outerAssumptions, ...acc];
      const res = (() => { this.branchDepth++; try { return this.scanStatements(scope, branch.block, branchCond, false); } finally { this.branchDepth--; this.gate = outerGate; this.assumptions = outerAssumptions; } })();
      hasReturn ||= res.mayReturn;
      if (!gate || gate === outerGate) {
        mayReturn ||= res.mayReturn;
        if (decided && taken) { mustReturn = res.mustReturn; returnGate = res.returnGate ?? (res.mustReturn ? takenGate : undefined); }
      }
    }
    if (!mayReturn && hasReturn && acc.length) this.assumptions = [...this.assumptions, ...acc];
    return { mayReturn, mustReturn, returnGate };
  }

  private scanStatements(scope: Scope, container: PyNode, conditional: boolean, main: boolean): { mayReturn: boolean; mustReturn: boolean; returnGate?: Gate } {
    let returned = false, mustReturn = false, returnGate: Gate | undefined;
    for (const entry of statements(container)) {
      // Statements after one that may return (an early return in a helper or factory) run only on some paths.
      if (returned) conditional = true;
      if (entry.type === 'import_statement' || entry.type === 'import_from_statement') {
        for (const dep of importDependencies(scope.module.file, statementImports(entry), file => this.modules.modules.has(file))) {
          this.module(this.modules.modules.get(dep)!);
        }
      } else if (entry.type === 'decorated_definition') {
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
          this.mutation(ref(scope, node), left, conditional);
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
        mustReturn = true;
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
        const typeChecking = entry.type === 'if_statement' &&
          /^(?:\w+\.)?TYPE_CHECKING$/.test(unwrap(field(entry, 'condition'))?.text ?? '');
        const primary = field(entry, 'consequence');
        if (entry.type === 'if_statement' && !mainGuard && !typeChecking) {
          const res = this.scanIf(scope, entry, conditional);
          if (res.mustReturn) {
            mustReturn = true;
            if (res.returnGate) { this.gate ??= res.returnGate; returnGate ??= res.returnGate; }
            // Returned on every path, decided without assumptions: the statements after it never run.
            else break;
          }
          else if (res.mayReturn) returned = true;
          continue;
        }
        returned ||= !returns(entry).next().done;
        for (const child of children(entry)) {
          if (child.type === 'block') {
            if (typeChecking && child.id === primary?.id) continue;
            this.scan(scope, child, true, mainGuard && child.id === primary?.id);
          } else for (const block of children(child).filter(node => node.type === 'block')) this.scan(scope, block, true);
        }
      }
    }
    return { mayReturn: returned || mustReturn, mustReturn, returnGate };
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
    // A branch that does not run at the default config binds nothing; the router the name keeps carries its guard.
    if (this.gate) {
      const name = left?.type === 'identifier' ? left.text : undefined, at = this.binder(ref(scope, left ?? value));
      const kept = name === undefined ? undefined : this.wrappedBindings.get(at)?.get(name) ?? this.bindings.get(at)?.get(name);
      if (kept) this.applyGuard(kept.notes, kept.issues, true);
      return;
    }
    const router = conditional ? undefined : this.router(binding);
    const wrapped = this.wrapped(binding) ?? (value.type === 'call' ? this.wrapperArgument(binding) :
      router ? undefined : this.servedApp(binding));
    if (left?.type !== 'identifier' || conditional) return;
    // A binding made in a branch taken at the default config holds there under the branch's assumptions.
    const bound = wrapped ?? router;
    if (bound && this.assumptions.length) this.applyGuard(bound.notes, bound.issues);
    // Helpers that receive a name bound in a branch resolve it statically, which a branch binding does not settle.
    if (bound && this.branchDepth) this.issue(bound.issues, `branch-bound router registration unresolved: ${left.text}`, binding);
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
      if (this.gate) this.launchGuards.push({ gate: this.gate, assumptions: [] });
      else if (!conditional) {
        this.launches.push(binding);
        if (this.assumptions.length) this.launchGuards.push({ assumptions: this.assumptions });
      }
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
      this.module(module);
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
      if (target) this.module(target);
      return target ? fastapi(this.modules.commandBinding(target, match[2])) : undefined;
    } else {
      // The working directory is taken to be the project root, so only a root launch file is followed.
      if (directory !== '.' || launch.chdir) return;
      const file = ['main.py', 'app.py', 'api.py', 'app/main.py', 'app/app.py', 'app/api.py'].find(file => this.modules.modules.has(file));
      // Another module at the discovered path elsewhere in the project may be the one in the working directory.
      module = file ? this.modules.onlyModule([file]) : undefined;
    }
    if (!module) return;
    this.module(module);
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
    // Which app a guarded `uvicorn.run` serves (or whether it runs) holds only under its guard's assumptions.
    if (all.length > 1) {
      for (const app of all) for (const { gate, assumptions } of this.launchGuards) {
        const saved = this.assumptions;
        this.assumptions = assumptions;
        try { this.applyGuard(app.notes, app.issues, true, gate); } finally { this.assumptions = saved; }
      }
    }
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
    const prevModule = this.activeModule;
    this.activeModule = scope.module.file;
    try {
      this.withoutGuard(() => this.scan(scope, scope.module.tree.rootNode, false));
    } finally {
      this.activeModule = prevModule;
    }
  }

  // Materializes deferred include_router calls in registration order after all modules that may mutate an included
  // router have been processed, excluding routes/issues added later in the same caller module and marking late
  // cross-module mutations as order-unresolved.
  finalize() {
    for (let run; (run = this.lazyEntries.shift());) run();
    const materialized = new Map<Router, MaterializedRouter>();
    const visiting = new Set<Router>();
    const materialize = (router: Router): MaterializedRouter => {
      const cached = materialized.get(router);
      if (cached) return cached;
      if (visiting.has(router)) return { items: [], ownCount: 0, emptyIssues: [] };
      visiting.add(router);
      const items: MaterializedItem[] = [];
      const routes: Route[] = [];
      const mounts: Mount[] = [];
      const emptyIssues: MaterializedRouter['emptyIssues'] = [];
      const ownCount = router.issues.length;
      for (let stepIndex = 0; stepIndex < router.steps.length; stepIndex++) {
        const step = router.steps[stepIndex];
        if (step.kind === 'route') {
          routes.push(step.route);
          items.push({ kind: 'route', route: step.route, stepIndex, module: step.module });
        } else if (step.kind === 'mount') {
          step.mount.index = routes.length;
          mounts.push(step.mount);
          items.push({ kind: 'mount', mount: step.mount });
        } else {
          const { include } = step;
          const { included } = include;
          if (visiting.has(included)) {
            this.issue(router.issues, 'included router unresolved', include.binding);
            continue;
          }
          const child = materialize(included);
          const childRoutes = child.items.filter((item): item is Extract<MaterializedItem, { kind: 'route' }> =>
            item.kind === 'route' && !(item.stepIndex >= include.at && item.module === include.callerModule));
          const includedModules = this.issueModules.get(included.issues) ?? [];
          const includedOwn = included.issues.slice(0, child.ownCount).filter((_, i) => i < include.issuesAt || includedModules[i] !== include.callerModule);
          const inheritedEmpty = child.emptyIssues.flatMap(entry =>
            entry.stepIndex >= include.at && entry.module === include.callerModule ? [] : entry.issues);
          const issues: BackendIssue[] = [...include.issues, ...includedOwn, ...inheritedEmpty];
          const late = childRoutes.find(item => item.stepIndex >= include.at);
          if (late && !issues.some(issue => issue.reason === 'registration order across modules unresolved')) {
            const issue = { ...site(late.route.binding), reason: 'registration order across modules unresolved' };
            issues.push(issue);
            if (!included.issues.some(other => other.reason === 'registration order across modules unresolved')) {
              this.pushIssues(included.issues, [issue], late.module);
            }
          }
          const notes: string[] = [...included.notes, ...include.notes];
          for (const { route } of childRoutes) {
            const expanded: Route = {
              ...route, path: router.prefix + include.path + route.path, conditional: include.conditional || route.conditional,
              ...looseRoute(router, include.override ? '\0' : include.path, route.loose ?? route.path, [include.override, ...route.overrides ?? []]),
              dependencies: [...route.inject ? [...router.dependencies, ...include.dependencies, ...route.dependencies] : []],
              issues: [...issues, ...route.issues], notes: [...notes, ...route.notes], off: route.off ?? include.off,
              lazy: route.lazy ?? include.lazy
            };
            routes.push(expanded);
            items.push({ kind: 'route', route: expanded, stepIndex, module: step.module });
          }
          // An include that is off at the default config, of a router whose routes are not all known: those routes
          // would be served when its guard holds.
          if (!childRoutes.length && include.off && issues.length) this.applyGuard(router.notes, router.issues, true, include.off);
          if (!childRoutes.length && !include.off) {
            this.pushIssues(router.issues, issues, step.module);
            emptyIssues.push({ stepIndex, module: step.module, issues });
          }
        }
      }
      visiting.delete(router);
      router.routes = routes;
      router.mounts = mounts;
      router.steps = items.map(item => item.kind === 'route'
        ? { kind: 'route', route: item.route, module: item.module }
        : { kind: 'mount', mount: item.mount });
      const result: MaterializedRouter = { items, ownCount, emptyIssues };
      materialized.set(router, result);
      return result;
    };
    for (const router of this.routers.values()) materialize(router);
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
  shadow?: BackendEndpoint['shadow']; lazy?: Lazy;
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
  conditional = false, path = new Set([router]), shadow?: Entry['shadow'], lazy?: Lazy): Generator<Entry> {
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
        yield* entries(target, at, chain, inherited, seen, cond, new Set(path).add(target), hidden, mount.lazy ?? lazy);
        reason = 'no indexed route of the mounted application matches';
      }
      yield { mount, path: at + '/{path:path}', middleware: chain, conditional: cond, notes: seen, shadow: hidden, lazy: mount.lazy ?? lazy,
        issues: reason ? [...inherited, { ...site(mount.binding), reason }] : inherited };
    }
    const route = router.routes[index];
    if (route) yield { route, path: prefix + route.path, loose: route.loose && prefix + route.loose, middleware, issues: [...issues, ...route.issues], notes: [...notes, ...route.notes],
      conditional: conditional || route.conditional, shadow, lazy: route.lazy ?? lazy };
  }
}

// The built-in docs routes of an app and of every app mounted in it, under their mount paths.
function* docsRoutes(router: Router, prefix = '', path = new Set([router])): Generator<[string, Router]> {
  for (const docs of router.docs) yield [prefix + docs, router];
  for (const mount of router.mounts) {
    if (mount.target && !path.has(mount.target) && path.size <= 4) yield* docsRoutes(mount.target, prefix + mount.path, new Set(path).add(mount.target));
  }
}

// Reads and parses Python sources entry-first: run-config entrypoints (else FastAPI(/APIRouter( text pre-filter
// matches) expand breadth-first over imports before unrelated runtime files; non-runtime trees go last.
function readPythonSources(root: string, parser: Parser, backend: BackendIndex, parsed: PyModule[],
  launches: Launch[], scripts: ScriptTarget[], entrypoint: string | null | undefined) {
  const allFileSet = new Set(pythonFiles(root)), allFiles = [...allFileSet];
  const runtimeFiles = allFiles.filter(file => !nonRuntimePath.test(file));
  const nonRuntimeFiles = allFiles.filter(file => nonRuntimePath.test(file));
  const fileLimit = envLimit('NEORION_PYTHON_FILE_BUDGET', 4096);
  let bytesLeft = envLimit('NEORION_PYTHON_BYTE_BUDGET', 32 * 1024 * 1024), limited = false;
  const hasFile = (file: string) => allFileSet.has(file);
  const sizeOf = (file: string) => { try { return statSync(join(root, file)).size; } catch { return -1; } };
  const readText = (file: string) => { try { return readFileSync(join(root, file), 'utf8'); } catch { return; } };
  const resolveTarget = (candidates: (string | undefined)[], suffixes: string[], anywhere = false) => {
    const found = new Set(candidates.filter((file): file is string => !!file && hasFile(file)));
    const match = (pool: string[]) => pool.filter(file => suffixes.some(s => file === s || file.endsWith('/' + s)));
    if (!found.size || anywhere) for (const file of (m => m.length ? m : match(nonRuntimeFiles))(match(runtimeFiles))) found.add(file);
    return [...found];
  };
  const resolveModule = (dotted: string, bases: string[], anywhere = false) => /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(dotted) ?
    resolveTarget([...new Set([...bases, '', 'src', 'backend'])].map(b => moduleFileAt(hasFile, b ? posix.join(b, dotted.replace(/\./g, '/')) : dotted.replace(/\./g, '/'))),
      [dotted.replace(/\./g, '/') + '.py', dotted.replace(/\./g, '/') + '/__init__.py'], anywhere) : [];
  const resolvePath = (target: string, bases: string[], anywhere = false) => {
    const rel = posix.normalize(target).replace(/^\.\/|\/+$/g, '');
    return !rel || rel.startsWith('../') || rel.startsWith('/') ? [] : resolveTarget([...new Set(bases)].map(base => {
      const joined = posix.normalize(base ? posix.join(base, rel) : rel).replace(/\/+$/, '');
      return joined.endsWith('.py') ? (hasFile(joined) ? joined : undefined) : moduleFileAt(hasFile, joined);
    }), [rel, rel + '/__init__.py'].filter(path => path.endsWith('.py')), anywhere);
  };

  const entryMatch = entrypoint && /^([\w.]+):(\w+)$/.exec(entrypoint), explicitSeeds = new Set<string>();
  let hasUnresolved = false;
  for (const launch of launches) {
    const dir = posix.dirname(launch.file), bases = [dir === '.' ? '' : dir, ''];
    const hits = launch.target ? resolveModule(launch.target.module, bases, launch.chdir) :
      launch.path ? resolvePath(launch.path, bases, launch.chdir) :
      launch.server === 'fastapi' && !launch.unresolved ? (entryMatch && !launch.chdir ? resolveModule(entryMatch[1], ['']) :
        !launch.chdir && dir === '.' ? ['main.py', 'app.py', 'api.py', 'app/main.py', 'app/app.py', 'app/api.py'].filter(hasFile).slice(0, 1) : []) :
      launch.seed?.module ? resolveModule(launch.seed.module, [launch.seed.base ?? '', ...bases], launch.chdir) :
      launch.seed?.path ? resolvePath(launch.seed.path, bases, launch.chdir) : [];
    for (const file of hits) explicitSeeds.add(file);
    if (launch.unresolved || launch.worker === false || !hits.length) hasUnresolved = true;
  }
  if (entryMatch) for (const file of resolveModule(entryMatch[1], [''])) explicitSeeds.add(file);

  const scriptSeeds: string[] = [], otherScripts: string[] = [];
  for (const script of scripts) {
    for (const file of resolveModule(script.module, [posix.dirname(script.file) === '.' ? '' : posix.dirname(script.file)])) {
      if (explicitSeeds.has(file) || scriptSeeds.includes(file)) continue;
      const text = sizeOf(file) > 0 ? readText(file) : undefined;
      if (text && scriptText.test(text)) scriptSeeds.push(file);
      else if (!otherScripts.includes(file)) otherScripts.push(file);
    }
  }
  const preFilter = (files: string[]) => {
    const apps: string[] = [], routers: string[] = [];
    for (const file of files) {
      const text = sizeOf(file) > 0 ? readText(file) : undefined;
      if (text && appText.test(text)) apps.push(file);
      else if (text && routerText.test(text)) routers.push(file);
    }
    return { apps, routers };
  };

  let prefiltered: { apps: string[]; routers: string[] } | undefined, seeds = [...explicitSeeds, ...scriptSeeds];
  if (!seeds.length || hasUnresolved) {
    prefiltered = preFilter(runtimeFiles);
    seeds = [...new Set([...seeds, ...(prefiltered.apps.length ? prefiltered.apps : !seeds.length ? prefiltered.routers : [])])];
    if (!seeds.length) seeds = otherScripts.length ? otherScripts : (({ apps, routers }) => apps.length ? apps : routers)(preFilter(nonRuntimeFiles));
  }

  const enqueued = new Set<string>(), queue: string[] = [];
  const enqueue = (file: string) => { if (hasFile(file) && !enqueued.has(file)) { enqueued.add(file); queue.push(file); } };
  // Modules defining the decorators a parsed module applies (and the helpers those hand the function to) are parsed
  // next, ahead of the import queue: a route handler's endpoint decorators decide what FastAPI registers. Past the
  // source limit they may still use a small reserve.
  const prioritised = new Set<string>(), urgent: string[] = [];
  const prioritise = (file: string) => { if (hasFile(file) && !prioritised.has(file)) { prioritised.add(file); urgent.push(file); } };
  let reserveFiles = 32, reserveBytes = 2 * 1024 * 1024;
  const parseOne = (file: string, reserved = false): PyModule | undefined => {
    const size = sizeOf(file);
    if (size < 0) return;
    if (reserved && (parsed.length >= fileLimit || bytesLeft < size) && reserveFiles > 0 && reserveBytes >= size) {
      reserveFiles--;
      reserveBytes -= size;
    } else {
      bytesLeft -= size;
      if (parsed.length >= fileLimit || bytesLeft < 0) {
        backend.issues.unshift({ file, line: 1, reason: 'Python source analysis limit reached' });
        return void (limited = true);
      }
    }
    const source = readText(file), tree = source !== undefined ? parser.parse(source) : undefined;
    if (source !== undefined && !tree) backend.issues.push({ file, line: 1, reason: 'Python source could not be parsed' });
    else if (tree) {
      if (tree.rootNode.hasError) backend.issues.push({ file, line: 1, reason: 'Python syntax incomplete' });
      return parsed[parsed.push({ file, tree }) - 1];
    }
  };
  const done = new Set<string>();
  const bfs = (initial: string[]) => {
    let head = queue.length;
    for (const file of initial) enqueue(file);
    while ((urgent.length || head < queue.length) && !limited) {
      const reserved = !!urgent.length, file = urgent.length ? urgent.shift()! : queue[head++];
      if (done.has(file)) continue;
      done.add(file);
      const mod = parseOne(file, reserved);
      if (limited || !mod) continue;
      const { imports, launches: codeLaunches, decorated, forwarded } = treeImports(mod.tree), dir = posix.dirname(file);
      for (const dep of importDependencies(file, decorated, hasFile)) prioritise(dep);
      if (prioritised.has(file)) for (const dep of importDependencies(file, forwarded, hasFile)) prioritise(dep);
      for (const dep of importDependencies(file, imports, hasFile)) enqueue(dep);
      for (const dotted of codeLaunches) for (const dep of resolveModule(dotted, [dir === '.' ? '' : dir])) enqueue(dep);
      const parts = file.split('/');
      for (let n = 1; n < parts.length; n++) enqueue(parts.slice(0, n).join('/') + '/__init__.py');
    }
  };

  bfs(seeds);
  if (!limited) {
    const unseen = (file: string) => !enqueued.has(file) && !done.has(file);
    const restRuntime = runtimeFiles.filter(unseen), restNonRuntime = nonRuntimeFiles.filter(unseen);
    let sum = 0;
    if (restRuntime.length && (restRuntime.length + restNonRuntime.length > fileLimit - parsed.length ||
        [...restRuntime, ...restNonRuntime].some(file => (sum += Math.max(0, sizeOf(file))) > bytesLeft))) {
      bfs(prefiltered ? prefiltered.routers.filter(file => !enqueued.has(file)) : (({ apps, routers }) => [...apps, ...routers])(preFilter(restRuntime)));
    }
    for (const file of [...restRuntime, ...restNonRuntime]) {
      if (limited) break;
      if (!enqueued.has(file) && !done.has(file)) { enqueued.add(file); done.add(file); parseOne(file); }
    }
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
    const { launches, scripts, limit } = launchCommands(root);
    const entrypoint = pyprojectEntrypoint(root);
    readPythonSources(root, parser, backend, parsed, launches, scripts, entrypoint);
    const modules = new PyModules(parsed);
    const registration = new Registration(modules, root, hasFrontend(backend.version));
    const allModules = [...modules.modules.values()];
    for (const module of allModules) if (!nonRuntimePath.test(module.module.file)) registration.module(module);
    registration.finalize();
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
      registration.finalize();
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
    for (const module of allModules) if (nonRuntimePath.test(module.module.file)) registration.module(module);
    registration.finalize();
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
    const coverage = /^(?:included router unresolved|router passed to an unresolved call|mounted sub-application not indexed|APIRouter subclass .+ not resolved|router constructor arguments unresolved|APIRouter subclass .+ (?:call arguments unresolved|depth exceeded))$/;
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
        const chain = [...entry.middleware, ...route?.wrappers ?? [], ...layers, ...route?.decorators ?? []].map(intern);
        const handler = route ? { ...site(route.handler), name: nameOf(route.handler.node) } :
          { ...site(mount!.binding), name: `mount ${mount!.label}` };
        for (const method of route?.methods ?? ['*']) {
          const path = entry.path.replace(/\{(\w+)(?::\w+)?\}/g, ':$1') || '/';
          const routeSite = route && site(route.binding);
          const shadow = route?.off ? {
            ...route.off.at, absent: true,
            reason: `route ${method} ${path} (${routeSite!.file}:${routeSite!.line}) behind ${route.off.text}${route.off.detail ? ` (${route.off.detail})` : ''}, off at the default config` +
              (route.off.env ? '; env may override' : '')
          } : entry.shadow;
          const endpoint: BackendEndpoint = {
            id: backend.endpoints.length, path,
            rawPath: entry.path, method, handler, site: site(route?.binding ?? mount!.binding), chain,
            flags: entry.conditional ? ['cond'] : undefined, notes: [...notes], app: apps.length > 1 ? site(app.binding) : undefined,
            shadow, ...entry.lazy ? { lazy: entry.lazy } : {}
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
