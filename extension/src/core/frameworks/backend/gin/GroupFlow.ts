import { posix } from 'node:path';
import type { Node } from 'web-tree-sitter';
import type { BackendEndpoint, BackendIndex, BackendIssue, BackendLayer, Site } from '../BackendTypes';
import { ginModule } from '../../BackendProbe';
import { children, field, fields, goString } from '../treesitter/GoSyntax';
import { ConfigGates } from './ConfigGates';
import { ConfigPrefix, type ConfigField } from './ConfigPrefix';
import { GinReach } from './GinReach';
import { engineHolder, libraryEngine, nameTest, type LibraryEngine } from './LibraryEngine';
import type { Scalar } from './SettingsDefaults';
import { constrained, constraintOf, declarationName, type Binding, type Declaration, type GoFile, type GoPackages } from './GoPackages';

// A guard marks code that may not run: a branch body, or the rest of an invocation after a possible early return.
// A return guard records the engines its early return may hand back to callers (returned or stored where tracked).
// A return guard created after any call that may serve an engine never exempts later registrations: the served engine
// already lacks them on that path.
// A gate guard comes from a configuration value read at the app's default configuration (see ConfigGates): `runs` says
// whether the guarded code runs there. It only decides middleware layers; routes under it stay conditional, except
// under a gate on settings defaults (`notes` set): a route it skips is kept only as an absent shadow.
// A library guard marks code a library may call (a function value handed to an unresolved call): it never runs on its own
// path of the caller, so whatever it registers stays conditional even on an engine it creates itself.
// In the walk from an engine's static callers (see anchorUnreached), a return guard also records how many engines existed
// at the last call that may serve one (`engines`): an engine created after it was not served by it. A return guard whose
// condition is a gate on settings defaults carries it: `runs` then says whether the code after the early return runs, and
// it decides the routes and layers after it even in the engine's creating call chain. One whose condition reads a settings
// default it cannot decide (`undecided`) keeps them conditional there and names it.
type Guard = {
  id: number; kind: 'branch' | 'return'; call: number; leaks?: Set<Origin>; served?: boolean; gate?: Gate; library?: boolean;
  engines?: number; undecided?: BackendIssue;
};
type Gate = { runs: boolean; issue: BackendIssue; notes?: string[] };
// Guards active where an engine was created, and the invocations enclosing it. They cannot separate its routes.
type Origin = { guards: Set<number>; calls: Set<number> };
type RawLayer = { layer: BackendLayer; guards: Guard[] };
type Group = {
  kind: 'group'; path: string; engine: boolean; layers: number[]; issues: BackendIssue[]; routes: BackendEndpoint[];
  origin: Origin; byValue?: boolean;
  // `inexact`: an entry of unknown number (an unresolved handler or spread, a conditional entry, an unmodelled write of
  // the list) sits in its handler list, so positions in it are unknown. `prefix`: the list starts with entries of unknown number a library added (see anchor); it holds the
  // positions written into that prefix, in the order of the shown layers that start the list (see handlersWrite).
  inexact?: boolean; prefix?: number[];
  // Layers whose order relative to an entry written at an unknown slot of the library prefix is unknown (see handlersWrite).
  // Replaced, never mutated: groups copied from this one keep the list they were created with.
  unordered?: number[];
  // Where its engine was created (gin.New() or gin.Default()): routes of different engines never compete for a request.
  server?: Site;
  // Set on an engine created in the walk from its static callers (see anchorUnreached), with how many engines existed
  // before it, and on the groups of that engine.
  anchored?: { order: number };
  // Notes of the settings defaults its path assumed (see Assumed). Replaced, never mutated.
  assumed?: string[];
  // An engine a required module builds (see libraryEngine): the entries its constructor added, by layer, with the name
  // runtime.FuncForPC gives each handler when known and how it is shown; and the note naming where it was built.
  seeded?: Map<number, { runtime?: string; label: string }>;
  engineNote?: string;
};
// A cobra.Command literal keeps its hook fields as members, the commands added to it, and whether anything outside the
// analysis could change them (an unresolved AddCommand argument, or the command escaping to an unknown call).
// `guards`: for a struct literal built in the walk from an engine's static callers (see anchorUnreached), the guards
// active where it was built. A field write under no other guard happens whenever the value exists.
type ObjectValue = {
  kind: 'object'; type: string; members: Map<string, Value>; pointer?: boolean;
  commands?: ObjectValue[]; opaque?: boolean; guards?: Set<number>;
};
// `external` names a package member of a module outside the analyzed source, such as a library registry variable.
type Reference = {
  kind: 'reference'; name: string; def?: Declaration; receiver?: Value; call?: string;
  closure?: Map<string, Value>; external?: string;
};
// The result of a library getter read before its setter ran. Only a nil check that guards the setter may consume it.
type Unset = { kind: 'unset'; cell: string; receiver: string; suffix: string; checked: boolean };
type Cell = { value?: Group; poisoned?: boolean; reads: Unset[] };
type Package = { kind: 'package'; path: string; name: string };
type Sequence = { kind: 'sequence'; values: Value[] };
type Address = { kind: 'address'; target: Node; frame: Frame };
// In the walk from an engine's static callers (see anchorUnreached): a local a settings getter assigned, at its default
// (see SettingsDefaults.scalar), with the notes naming each default assumed and where it was read. Code that needs a
// plain string sees an unknown value.
type Assumed = { kind: 'assumed'; value: Scalar; notes: string[]; site: Site };
type Value = string | Group | ObjectValue | Reference | Package | Sequence | Address | Unset | Assumed | undefined;
type GroupState = Pick<Group, 'layers' | 'issues' | 'prefix'> & { front?: number[] };
type Frame = {
  file: GoFile; locals: Map<string, Value>; declared: Set<string>; calls: Declaration[];
  via: string[]; conditional: boolean; mutations?: Map<Group, GroupState>;
  guards: Guard[]; invocations: number[];
  // Values a caller can still observe when this invocation returns: receiver, arguments and captured variables.
  roots: Value[]; captured: string[];
  // Set when a return of this invocation may hand back something other than an engine (nil, an error path, unknown).
  returns?: { other: boolean };
  // Set inside a followed hook of a CLI that declares flags. Flag parsing may write any variable before the hook runs.
  flagged?: boolean;
  // Set inside a function value followed as possibly called by a library (see escapeArguments). That call is already
  // partial; re-entering a function on the stack from there adds nothing new and is not reported.
  library?: boolean;
  // Set inside a call followed only for its result (it cannot reach Gin): calls it makes that cannot reach Gin either are
  // not followed.
  idle?: boolean;
  // Set while a functional option is applied (see unrollLocal): the option, named by the function that returned it.
  option?: string;
};
type Result = { value: Value; leaks?: Set<Origin> };
// A runnable CLI command: its hooks in run order, and whether it runs without arguments (the root).
type CliCommand = {
  command: ObjectValue; name?: string; root: boolean;
  hooks: { label: string; value: Value; via: string }[]; args: (label: string) => Argument[];
};
type Argument = { value: Value; node: Node; spread?: boolean };

const anyMethods = ['GET', 'POST', 'PUT', 'PATCH', 'HEAD', 'OPTIONS', 'DELETE', 'CONNECT', 'TRACE'];
const shortcuts = new Set(['GET', 'POST', 'PUT', 'PATCH', 'HEAD', 'OPTIONS', 'DELETE']);
const inert = new Set(['Run', 'RunTLS', 'RunUnix', 'RunFd', 'RunListener', 'RunQUIC', 'Handler', 'Routes',
  'BasePath', 'SetTrustedProxies', 'SetHTMLTemplate', 'LoadHTMLGlob', 'LoadHTMLFiles', 'SetFuncMap',
  'NoRoute', 'NoMethod', 'Static', 'StaticFS', 'StaticFile', 'StaticFileFS']);
const ginType = new Set(['Engine', 'RouterGroup', 'IRouter', 'IRoutes'].map(name => `${ginModule}#${name}`));
// Package members that create or name a router. Handler-only members such as Context cannot register routes.
// Methods that serve or stop a router (or an http.Server holding one). They add no routes or middleware.
const serving = /^(?:Run|Serve|ListenAndServe|Shutdown|Close)/;
// Router methods that add routes, groups or middleware.
const registration = /^(?:Use|Group|Handle|Any|Match|GET|POST|PATCH|PUT|DELETE|HEAD|OPTIONS)$/;
const ginRouterMembers = new Set(['Engine', 'RouterGroup', 'IRouter', 'IRoutes', 'New', 'Default', 'CreateTestContext', 'CreateTestContextOnly']);
const site = (frame: Frame, node: Node): Site => ({ file: frame.file.path, line: node.startPosition.row + 1 });
const isGroup = (value: Value): value is Group => typeof value === 'object' && value.kind === 'group';
const goOperator = (node: Node) => field(node, 'operator')?.text ?? node.text[0];
const copyGroup = (group: Group): Group => ({ ...group, layers: [...group.layers], issues: [...group.issues], byValue: true });
// Source text on one line. A method chain continued on the next line (`r.Use(a).\n\tUse(b)`) keeps its dots tight.
const text = (node: Node) => node.text.replace(/\.\s*\r?\n\s*/g, '.').replace(/\s*\r?\n[ \t]*/g, ' ');
const literal = (node: Node) => node.type === 'interpreted_string_literal' && node.text.includes('\\') ? undefined : goString(node.text);
const callName = (value: Value) => typeof value === 'object' && value.kind === 'reference' ? value.name : undefined;
const cobraModule = 'github.com/spf13/cobra';
const cobraCommand = `${cobraModule}#Command`;
const isCommand = (value: Value) => typeof value === 'object' && value.kind === 'object' && value.type === cobraCommand;
const isCliType = (type: string) => type === cobraCommand ||
  urfaveModule.test(type.slice(0, type.indexOf('#'))) && /#(?:App|Command)$/.test(type);
const wireModule = /^github\.com\/google\/wire(?:\/|$)/;
// urfave/cli v1, v2 and v3. An App (v1, v2) or Command literal keeps Action, Before, After and Commands (Subcommands in v1
// and v2) as members.
const urfaveModule = /^github\.com\/urfave\/cli(?:\/v[23])?$/;
const isUrfave = (value: Value) => typeof value === 'object' && value.kind === 'object' &&
  urfaveModule.test(value.type.slice(0, value.type.indexOf('#'))) && /#(?:App|Command)$/.test(value.type);
// Command fields whose callbacks are followed when the command runs. Any other field (a urfave flag Action, cobra Args or
// ValidArgsFunction, OnUsageError) holds callbacks the CLI may run that are not followed.
const followedFields = new Set(['Action', 'Before', 'After', 'Commands', 'Subcommands',
  ...['PersistentPreRun', 'PreRun', 'Run', 'PostRun', 'PersistentPostRun'].flatMap(name => [name, name + 'E'])]);
// Command names conventionally used for the command that starts the server. Only used to prefer one engine when routes
// of several commands match a request; the answer stays partial.
const serverCommands = new Set(['serve', 'server', 'run', 'start', 'web', 'daemon', 'http']);
// Statements that leave a loop body or a switch case early.
// Registration helpers followed per call chain. A cobra hook adds two frames (Execute and the hook literal) to the usual
// main > setup > router > group-helper > slice-element chain of layered apps.
const maxDepth = 12;
// Appends without spreading into arguments: a spread of a very large array exceeds the call stack.
const append = <T>(target: T[], items: Iterable<T>) => {
  for (const item of items) target.push(item);
};
const exits = new Set(['break_statement', 'continue_statement', 'goto_statement', 'return_statement', 'labeled_statement']);

// Query rows are capped at 400 bytes. A long call chain (cobra hooks, slice elements) first elides call arguments,
// then directories of call sites, then folds middle hops, so the note keeps its first and last hops intact.
// Whether every default noted was read from a settings map (see SettingsDefaults), not from the environment or a flag
// default: only those decide early returns and give values (see Assumed).
const settingsOnly = (notes: string[]) => notes.every(note => note.endsWith('; config may override)'));
const endpointLabel = (method: unknown, path: string) => `${typeof method === 'string' && /^[A-Z]+$/.test(method) ? method : '*'} ${path}`;

function viaNote(via: string[]) {
  const note = (hops: string[]) => `# registered via: ${hops.join(' > ')}`;
  let hops = [...via];
  const fits = () => Buffer.byteLength(note(hops)) <= 400;
  const steps: [RegExp, string][] = [[/\((.+)\) at /, '(...) at '], [/ at (?:[^ >]*\/)([^/ >]+:\d+)$/, ' at $1']];
  for (const [pattern, replacement] of steps) {
    for (let index = 0; index < hops.length && !fits(); index++) hops[index] = hops[index].replace(pattern, replacement);
  }
  const kept = [...hops];
  let folded = 0;
  while (!fits() && kept.length > 2) {
    const middle = Math.floor(kept.length / 2);
    kept.splice(middle, 1);
    folded++;
    hops = [...kept.slice(0, middle), `... ${folded} calls`, ...kept.slice(middle)];
  }
  return note(hops);
}

function joinGin(base: string, relative: string) {
  if (!relative) return base;
  // Go path.Join cleans repeated separators and dot segments. Gin restores the trailing slash.
  const joined = posix.normalize(`${base}/${relative}`).replace(/\/$/, '') || '/';
  return relative.endsWith('/') && joined !== '/' ? joined + '/' : joined;
}

export class GroupFlow {
  private readonly global = new Map<string, Value>();
  private readonly evaluating = new Set<string>();
  private readonly registries: BackendEndpoint[][] = [];
  private readonly engines: Group[] = [];
  private readonly layers = new Map<string, number>();
  private readonly visited = new Set<Declaration>();
  private readonly unmatched: BackendIssue[] = [];
  private steps = 0;
  private exhausted = false;
  private readonly raw: RawLayer[] = [];
  private guardCount = 0;
  private invocationCount = 0;
  private methodsByName?: Map<string, Declaration[]>;
  // Returning early from main ends the program, so it never separates a served route from its layers.
  private readonly entryCalls = new Set<number>();
  // Set once any call named like a server start (Run*, Serve*, ListenAndServe*) has been evaluated, with how many engines
  // existed at the last one.
  private served = false;
  private servedEngines = 0;
  // Library getter/setter pairs that hold an engine, keyed by receiver and property (`pkg#Runtime.Engine`).
  private readonly cells = new Map<string, Cell>();
  // Functions registered with cobra.OnInitialize and cobra.OnFinalize, in registration order.
  private readonly cobraHooks: { initializers: Value[]; finalizers: Value[]; opaque: boolean } =
    { initializers: [], finalizers: [], opaque: false };
  private readonly cobraParents = new Map<ObjectValue, ObjectValue>();
  // Whether every use of a package-level slice is an append in an init() of its package or a range over it.
  private readonly sliceSafety = new Map<string, boolean>();
  // Issues recorded on routers. Those no endpoint carries explain missing routes instead.
  private readonly routerIssues: BackendIssue[] = [];
  private cobraExecuted = false;
  // Engines returned by a call that has another return path which may yield nil or a non-engine value.
  private readonly maybeNil = new Set<Group>();
  // Router issues that reached at least one endpoint.
  private readonly reported = new Set<BackendIssue>();
  // Unknown call results a functional option stored in a field, with the option (see unrollLocal).
  private readonly optionOf = new WeakMap<object, string>();
  // Engine construction sites (gin.New, gin.Default) the walk evaluated, by file and offset.
  private readonly created = new Set<string>();
  // While the walk from main runs: each function (or function literal) it entered, with the frame of its first entry.
  private readonly entered = new Map<string, Frame>();
  private fromEntry = false;
  private readonly gates: ConfigGates;
  private readonly prefixes: ConfigPrefix;
  private readonly reach: GinReach;

  // `legacy` runs the forward search from main without the engine-anchored call graph (GinReach): every call is followed
  // and reach is decided by name. It is the fallback when that search cannot decide which CLI command serves Gin, fails or
  // exceeds its budget (see GinAdapter).
  constructor(private readonly packages: GoPackages, private readonly index: BackendIndex, private readonly legacy = false) {
    this.gates = new ConfigGates(packages);
    this.prefixes = new ConfigPrefix(packages);
    this.reach = new GinReach(packages, (file, node) => this.libraryGetter(file, node));
  }

  run() {
    const completed = new Set<string>();
    const active = new Set<string>();
    const initialize = (pkg: string) => {
      if (active.has(pkg) || completed.has(pkg)) return;
      active.add(pkg);
      for (const file of this.packages.sourcePackages(pkg)) {
        for (const dependency of file.imports.values()) initialize(dependency);
      }
      for (const [key] of this.packages.globals) {
        if (key.startsWith(pkg + '#')) this.globalValue(key);
      }
      // Go runs init functions in source order of the files as presented to the compiler; cmd/go presents them in
      // file name (byte) order (go spec "Package initialization"; os.ReadDir sorts by file name).
      const initializers = this.packages.initializers.filter(initializer => initializer.file.pkg === pkg)
        .sort((a, b) => a.file.path < b.file.path ? -1 : a.file.path > b.file.path ? 1 : 0);
      for (const initializer of initializers) this.invoke(initializer, [], undefined, this.frame(initializer.file));
      active.delete(pkg);
      completed.add(pkg);
    };
    const entries = [...this.packages.functions].filter(([key, def]) =>
      def.file.packageName === 'main' && key === `${def.file.pkg}#main`);
    this.fromEntry = true;
    for (const [, entry] of entries) {
      initialize(entry.file.pkg);
      this.entryCalls.add(this.invocationCount + 1);
      this.invoke(entry, [], undefined, this.frame(entry.file));
    }
    this.fromEntry = false;
    if (entries.length) {
      this.anchorUnreached();
      this.sources.clear();
    }
    if (!entries.length) {
      for (const file of this.packages.files) initialize(file.pkg);
    }
    // Libraries can expose server factories without an in-module main. Their caller is unknown.
    // A loader that builds an engine and returns it as an http.Handler counts too. In an app whose main did not reach
    // it, its routes are partial and name it.
    if (!this.index.endpoints.length) {
      for (const [key, def] of this.packages.functions) {
        const result = field(def.node, 'result');
        const resultType = this.packages.resolveType(this.packages.typeKey(def.file, result));
        const handler = resultType === 'net/http#Handler' && this.reachesGin(def);
        if (this.visited.has(def) || !ginType.has(resultType) && !handler || key.includes('.', key.indexOf('#'))) continue;
        const start = this.index.endpoints.length;
        // Without a caller every argument is unknown, including a variadic list (`middleware ...gin.HandlerFunc`).
        const unknown = children(field(def.node, 'parameters')).flatMap(param => fields(param, 'name').map(() =>
          ({ value: undefined, node: param, spread: param.type === 'variadic_parameter_declaration' })));
        this.invoke(def, handler ? unknown : [], undefined, { ...this.frame(def.file), conditional: true });
        const ids = this.index.endpoints.slice(start).map(endpoint => endpoint.id);
        if (entries.length && ids.length) this.index.issues.push({ file: def.file.path, line: def.node.startPosition.row + 1,
          reason: `entry unresolved: ${declarationName(def)} followed without a caller from main`, endpoints: ids });
      }
    }
    if (!this.index.endpoints.length && !this.engines.some(group => group.server)) {
      // No route and no engine created: functions and methods taking a router that no followed code called register on a
      // router of unresolved origin (see anchor). Those no other such function calls by name run first, so that a helper they call
      // runs with the prefix they give it; the others only when still not visited.
      const takers = [...this.packages.functions.values()].filter(def => !this.visited.has(def) && field(def.node, 'body') &&
        children(field(def.node, 'parameters')).some(param => ginType.has(this.packages.resolveType(this.packages.typeKey(def.file, field(param, 'type'))))));
      const called = new Map<Declaration, Set<string>>(takers.map(def => [def, new Set([...field(def.node, 'body')!.text
        .matchAll(/\b(\w+)\s*\(/g)].map(match => match[1]))]));
      const name = (def: Declaration) => field(def.node, 'name')?.text ?? '';
      const callers = (def: Declaration) => takers.some(other => other !== def && called.get(other)!.has(name(def)));
      for (const def of [...takers.filter(def => !callers(def)), ...takers.filter(callers)]) {
        if (this.visited.has(def)) continue;
        const recv = children(field(def.node, 'receiver'))[0];
        const receiver = recv && this.object(this.packages.typeKey(def.file, field(recv, 'type')));
        if (receiver) receiver.pointer = this.packages.isPointer(def.file, field(recv, 'type'));
        const start = this.index.endpoints.length;
        this.invoke(def, [], receiver, { ...this.frame(def.file), conditional: true });
        const ids = this.index.endpoints.slice(start).map(endpoint => endpoint.id);
        if (entries.length && ids.length) this.index.issues.push({ file: def.file.path, line: def.node.startPosition.row + 1,
          reason: `entry unresolved: ${declarationName(def)} followed without a caller from main`, endpoints: ids });
      }
    }
    if (!this.index.endpoints.length) {
      // No silent 0 results: name where the search for a router started.
      const [, entry] = entries.find(([, def]) => def.file.path === 'main.go') ?? entries[0] ?? [];
      if (entry) this.hint(this.frame(entry.file), entry.node, `no Gin route registration reached from ${entry.file.path}`);
      else this.unmatched.push({ file: 'go.mod', line: 1, reason: 'no main package or Gin router factory found', endpoints: [] });
    }
    // A router issue no endpoint carries (a cut-off helper, an escaped group) may explain a missing route.
    for (const issue of this.routerIssues) {
      if (!this.reported.has(issue)) this.unmatched.push({ ...issue, endpoints: [] });
    }
    if (!this.index.endpoints.length && !this.cobraExecuted && entries.length &&
      this.packages.files.some(file => [...file.imports.values()].includes(cobraModule))) {
      const [, entry] = entries.find(([, def]) => def.file.path === 'main.go') ?? entries[0];
      this.hint(this.frame(entry.file), entry.node, 'cobra command selection unresolved: no root command Execute call reached');
    }
    // urfave/cli runs the Action of the command os.Args selects, with the Before and After hooks of it and its parents.
    // Those are followed; its flag parsing, flag callbacks and the order of hooks across versions are not verified, so an
    // app using it is never complete.
    for (const file of this.packages.files) {
      const spec = children(file.tree.rootNode).filter(node => node.type === 'import_declaration')
        .flatMap(node => children(node).flatMap(inner => inner.type === 'import_spec_list' ? children(inner) : [inner]))
        .find(node => node.type === 'import_spec' && urfaveModule.test(goString(field(node, 'path')?.text ?? '') ?? ''));
      if (!spec) continue;
      this.index.issues.push({ file: file.path, line: spec.startPosition.row + 1, reason: 'urfave/cli command hooks and flag callbacks not verified' });
      break;
    }
    const seen = new Set<string>();
    // Specific reasons for missing routes come before generic ones.
    const specific = (issue: BackendIssue) => /^(?:cobra|Gin engine registry|router function slice|Gin registration)/.test(issue.reason);
    this.unmatched.sort((a, b) => Number(specific(b)) - Number(specific(a)));
    append(this.index.issues, this.unmatched.filter(issue => {
      const key = `${issue.file}:${issue.line}:${issue.reason}:${issue.endpoints ? 'missing' : ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }));
    for (const routes of this.registries) this.checkPaths(routes);
    if (!this.legacy && this.reach.exhausted) {
      // Past its budget, GinReach counts everything as reaching Gin: every call was followed.
      // First, so that it is not cut from a long answer.
      this.index.issues.unshift({ file: 'go.mod', line: 1, reason: 'Gin call graph budget exceeded: every call followed' });
    }
  }

  // Engine construction sites (gin.New(), gin.Default()) the walk from main never evaluated, because it stopped at its
  // budget or depth or could not resolve a call on the way, are walked from their static callers. The callers of the
  // function holding the site are found as the call graph resolves calls (GinReach.callees), and so on upward, until a
  // caller the walk from main entered. The call statement in that caller is then evaluated with a fresh budget of its own,
  // as the walk from main would have evaluated it: the statements before it are not walked again. Its receiver is the value
  // of its one binding (`x := pkg.NewServer()`), else an unknown value of its static type; the caller's other locals are
  // unknown. Each site is walked once, from the shortest chain; calls inside function literals (a restart callback handed
  // to a helper) are not taken as callers. A site no such chain reaches (dead code) adds nothing.
  // Its routes stay partial, naming the call: the walk from main did not reach them. The partials that walk left untied
  // to any route before (calls it cut off) are not about an engine created later on another path, and do not apply to
  // them (`except`).
  private anchoring = false;
  private anchorUnreached() {
    const sites = this.constructionSites().filter(found => !this.created.has(nodeKey(found.file, found.node)));
    if (!sites.length) return;
    const earlier = this.unmatched.filter(issue => !issue.endpoints);
    for (const construction of sites) {
      if (this.created.has(nodeKey(construction.file, construction.node))) continue;
      let fn: Node | undefined = construction.node;
      while (fn && fn.type !== 'function_declaration' && fn.type !== 'method_declaration') fn = fn.parent ?? undefined;
      if (!fn || this.entered.has(nodeKey(construction.file, fn))) continue;
      const start = this.callerChain({ file: construction.file, node: fn });
      if (!start) continue;
      const { entry, call, file } = start;
      const caller = enclosingFunction(call)!;
      const locals = new Map<string, Value>();
      for (const name of declaredNames(caller)) locals.set(name, undefined);
      const frame: Frame = { ...entry, file, locals, declared: new Set(locals.keys()), guards: [...entry.guards], mutations: undefined,
        idle: false, roots: [], captured: [], returns: { other: false } };
      // A call in a branch, a loop, a go or defer statement or a short-circuit operand of its caller may not run.
      if (branched(call, caller)) [frame.conditional, frame.guards] = [true, [...frame.guards, this.guard('branch', frame)]];
      const saved = [this.steps, this.exhausted] as const;
      [this.steps, this.exhausted, this.anchoring] = [0, false, true];
      const first = this.index.endpoints.length;
      try {
        const callee = field(call, 'function');
        const operand = callee?.type === 'selector_expression' ? field(callee, 'operand') : undefined;
        if (operand?.type === 'identifier' && locals.has(operand.text)) {
          locals.set(operand.text, this.bindingValue(caller, operand.text, call, frame) ?? this.typedValue(file, operand));
        }
        this.evaluate(call, frame);
      } finally {
        this.anchoring = false;
        this.steps = saved[0];
        this.exhausted ||= saved[1];
      }
      const ids = this.index.endpoints.slice(first).map(endpoint => endpoint.id);
      if (!ids.length) continue;
      this.index.issues.push({ ...site(frame, call), endpoints: ids,
        reason: `Gin engine not reached by the walk from main: followed from ${text(call)} through its static callers` });
      for (const issue of earlier) issue.except = [...issue.except ?? [], ...ids];
    }
  }

  // gin.New() and gin.Default() calls in files that import Gin and every build includes, found from the source text.
  private constructionSites(): Declaration[] {
    const sites: Declaration[] = [];
    for (const file of this.packages.files) {
      if (constrained(file)) continue;
      const aliases = [...file.imports].filter(([alias, path]) => path === ginModule && /^\w+$/.test(alias)).map(([alias]) => alias);
      if (!aliases.length) continue;
      const source = this.source(file);
      for (const alias of aliases) {
        for (const match of source.matchAll(new RegExp(`(?<![\\w.])${alias}\\s*\\.\\s*(?:New|Default)\\s*\\(`, 'g'))) {
          const name = file.tree.rootNode.descendantForIndex(match.index!);
          const selector = name?.parent;
          const call = selector?.parent;
          if (name?.type !== 'identifier' || selector?.type !== 'selector_expression' || !field(selector, 'operand')?.equals(name) ||
            call?.type !== 'call_expression' || !field(call, 'function')?.equals(selector)) continue;
          sites.push({ file, node: call });
        }
      }
    }
    return sites;
  }

  // The nearest call statement, in a function the walk from main entered, of a chain of statically resolved calls that
  // leads to the target function. Breadth first, so the shortest chain; among callers at the same distance, the first
  // in source order. Callers inside function literals are not followed.
  private callerChain(target: Declaration): { entry: Frame; call: Node; file: GoFile } | undefined {
    let queue = [target];
    const seen = new Set([nodeKey(target.file, target.node)]);
    for (let depth = 0; depth < maxDepth && queue.length; depth++) {
      const next: Declaration[] = [];
      for (const callee of queue) {
        for (const { file, call } of this.callSites(callee)) {
          const caller = enclosingFunction(call);
          if (!caller || caller.type === 'func_literal') continue;
          const key = nodeKey(file, caller);
          const entry = this.entered.get(key);
          if (entry) return { entry, call, file };
          if (seen.has(key) || seen.size >= 256) continue;
          seen.add(key);
          next.push({ file, node: caller });
        }
      }
      queue = next;
    }
  }

  // Calls in the analyzed source that resolve to a declared function or method, found by its name in the source text.
  private callSites(callee: Declaration): { file: GoFile; call: Node }[] {
    const name = field(callee.node, 'name')?.text;
    // Each lookup reads the whole source text: a module with many unreached sites gets a bounded number of them.
    if (!name || ++this.lookups > 256) return [];
    const method = callee.node.type === 'method_declaration';
    const pattern = new RegExp(`${method ? '\\.\\s*' : '(?<![\\w])'}${name}\\s*\\(`, 'g');
    const sites: { file: GoFile; call: Node }[] = [];
    for (const file of this.packages.files) {
      const source = this.source(file);
      if (!source.includes(name)) continue;
      for (const match of source.matchAll(pattern)) {
        let node: Node | null | undefined = file.tree.rootNode.descendantForIndex(match.index! + match[0].indexOf(name, method ? 1 : 0));
        if (node?.type !== 'identifier' && node?.type !== 'field_identifier' || node.text !== name) continue;
        if (node.parent?.type === 'selector_expression' && field(node.parent, 'field')?.equals(node)) node = node.parent;
        const call = node.parent;
        if (call?.type !== 'call_expression' || !field(call, 'function')?.equals(node)) continue;
        const targets = this.reach.callees(file, call);
        if (targets?.some(target => target.file === callee.file && target.node.equals(callee.node))) sites.push({ file, call });
      }
    }
    return sites;
  }

  // The value a local of a function holds at a call, when exactly one statement may have written it by then: a
  // declaration or assignment from a single value, evaluated now. Writes after the call count only when a loop or a
  // function literal holds them (they may run first). Undefined otherwise.
  private bindingValue(fn: Node, name: string, call: Node, frame: Frame): Value {
    const writes: { statement: Node; left: Node[]; right: Node[] }[] = [];
    let other = false;
    const stack = [fn];
    while (stack.length) {
      const node = stack.pop()!;
      append(stack, children(node));
      let left: Node[] = [];
      let right: Node[] = [];
      if (node.type === 'short_var_declaration' || node.type === 'assignment_statement') {
        [left, right] = [children(field(node, 'left')), children(field(node, 'right'))];
      } else if (node.type === 'var_spec') [left, right] = [fields(node, 'name'), children(field(node, 'value'))];
      else if (node.type === 'range_clause' || node.type === 'inc_statement' || node.type === 'dec_statement' ||
        node.type === 'unary_expression' && goOperator(node) === '&') {
        const targets = node.type === 'range_clause' ? children(field(node, 'left')) :
          node.type === 'unary_expression' ? [field(node, 'operand')] : children(node).slice(0, 1);
        if (targets.some(target => target?.type === 'identifier' && target.text === name)) other = true;
        continue;
      } else continue;
      if (!left.some(target => target.type === 'identifier' && target.text === name)) continue;
      let looped = false;
      let literal = false;
      for (let current = node.parent; current && !current.equals(fn); current = current.parent) {
        if (current.type === 'func_literal') literal = true;
        if (current.type === 'for_statement' && current.startIndex <= call.startIndex && call.endIndex <= current.endIndex) looped = true;
      }
      if (node.startIndex > call.endIndex && !looped && !literal) continue;
      writes.push({ statement: node, left, right });
    }
    if (other || writes.length !== 1) return;
    const [{ statement, left, right }] = writes;
    if (statement.startIndex > call.startIndex || enclosingFunction(statement) !== undefined && !enclosingFunction(statement)!.equals(fn)) return;
    const index = left.findIndex(target => target.type === 'identifier' && target.text === name);
    const value = right.length === left.length ? right[index] : right.length === 1 && index === 0 ? right[0] : undefined;
    return value && this.assignmentValue(value, frame);
  }

  private lookups = 0;
  private readonly sources = new Map<GoFile, string>();
  private source(file: GoFile) {
    let text = this.sources.get(file);
    if (text === undefined) this.sources.set(file, text = file.tree.rootNode.text);
    return text;
  }

  // An unknown value of an expression's static type, when that is a struct declared in the module (see declaredResult).
  private typedValue(file: GoFile, node: Node): Value {
    const type = this.reach.typeOfExpression(file, node);
    const object = type ? this.object(type) : undefined;
    if (object) object.pointer = true;
    return object;
  }

  private frame(file: GoFile): Frame {
    return { file, locals: new Map(), declared: new Set(), calls: [], via: [], conditional: false, guards: [], invocations: [],
      roots: [], captured: [] };
  }

  private guard(kind: Guard['kind'], frame: Frame): Guard {
    return { id: ++this.guardCount, kind, call: frame.invocations.at(-1) ?? 0 };
  }

  // An early return in main ends the program. One in the engine's creating call chain separates nothing only when the
  // engine stays unreachable to the caller on that path: otherwise the caller may serve it without the skipped layers.
  // In the walk from an engine's static callers, a serve call before the engine existed did not serve it, and an early
  // return decided or left undecided at the settings defaults is relevant wherever it is (see Guard).
  private relevant(guards: Guard[], group: Group) {
    return guards.filter(guard => guard.library || guard.kind === 'return' && (!!guard.gate?.notes || !!guard.undecided) ||
      !group.origin.guards.has(guard.id) && !(guard.kind === 'return' &&
      (!guard.served || !!group.anchored && guard.engines !== undefined && group.anchored.order >= guard.engines) &&
      (this.entryCalls.has(guard.call) || group.origin.calls.has(guard.call) && !guard.leaks?.has(group.origin))));
  }

  // Origins of every engine reachable from tracked values.
  private reachable(values: Value[]) {
    const origins = new Set<Origin>();
    const seen = new Set<object>();
    const stack = [...values];
    while (stack.length) {
      const value = stack.pop();
      if (typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      if (isGroup(value)) origins.add(value.origin);
      else if (value.kind === 'object') append(stack, value.members.values());
      else if (value.kind === 'sequence') append(stack, value.values);
      else if (value.kind === 'address') stack.push(this.evaluate(value.target, value.frame));
      else if (value.kind === 'reference') stack.push(value.receiver, ...value.closure?.values() ?? []);
    }
    return origins;
  }

  private mutable(group: Group, frame: Frame) {
    const mutations = frame.mutations;
    if (mutations && !mutations.has(group)) mutations.set(group, {
      layers: [...group.layers], issues: [...group.issues], prefix: group.prefix
    });
  }

  private issue(frame: Frame, node: Node, reason: string, group?: Group, prefix?: string) {
    const issue: BackendIssue = { ...site(frame, node), reason, ...prefix ? { prefix } : {} };
    if (group) {
      this.mutable(group, frame);
      this.routerIssues.push(issue);
    }
    (group?.issues ?? this.unmatched).push(issue);
  }

  // Explains why routes may be missing. Shown only for queries that match no route.
  private hint(frame: Frame, node: Node, reason: string) {
    this.unmatched.push({ ...site(frame, node), reason, endpoints: [] });
  }

  private globalValue(key: string): Value {
    if (this.global.has(key)) return this.global.get(key);
    const binding = this.packages.globals.get(key);
    if (!binding || this.evaluating.has(key)) return;
    this.evaluating.add(key);
    const type = field(binding.node, 'type');
    // A nil slice declared without a value is tracked like make([]T, 0) when only init() appends fill it.
    const value: Value = binding.value ? this.assignmentValue(binding.value, this.frame(binding.file)) :
      type?.type === 'slice_type' && binding.node.type === 'var_spec' && this.sliceSafe(key) ? { kind: 'sequence', values: [] } as Sequence :
      this.object(this.packages.typeKey(binding.file, type));
    this.global.set(key, value);
    this.evaluating.delete(key);
    return value;
  }

  private symbol(pkg: string, name: string, display: string): Value {
    const key = `${pkg}#${name}`;
    if (this.packages.globals.has(key)) return this.globalValue(key);
    const def = this.packages.functions.get(key);
    if (def) return { kind: 'reference', name: declarationName(def), def };
    if (pkg === 'net/http' && name.startsWith('Method') && anyMethods.includes(name.slice(6).toUpperCase())) {
      return name.slice(6).toUpperCase();
    }
    if (pkg === ginModule) return { kind: 'reference', name: display };
    if (!this.packages.sourcePackages(pkg).length) return { kind: 'reference', name: display, external: key };
  }

  private object(type: string): ObjectValue | undefined {
    const key = this.packages.resolveType(type);
    if (this.packages.types.has(key)) return { kind: 'object', type: key, members: new Map() };
  }

  private member(object: ObjectValue, name: string, seen = new Set<string>()): Value {
    if (seen.has(object.type)) return;
    const definition = this.packages.types.get(object.type);
    const method = this.packages.functions.get(`${object.type}.${name}`);
    if (method) return { kind: 'reference', name: declarationName(method), def: method, receiver: object };
    if (object.members.has(name)) return object.members.get(name);
    const declared = definition?.fields.get(name);
    if (declared) {
      const child = this.object(declared.type);
      object.members.set(name, child);
      return child;
    }
    const inherited = [...definition?.fields ?? []].filter(([, member]) => member.embedded).map(([key]) => {
      const child = this.member(object, key, seen);
      if (typeof child === 'object' && child.kind === 'object') return this.member(child, name, new Set([...seen, object.type]));
    }).filter(value => value !== undefined);
    if (inherited.length === 1) return inherited[0];
  }

  private dereference(value: Value): Value {
    return typeof value === 'object' && value.kind === 'address' ? this.evaluate(value.target, value.frame) : value;
  }

  private copyObject(object: ObjectValue): ObjectValue {
    const members = new Map<string, Value>();
    for (const [name, value] of object.members) {
      if (typeof value === 'object' && value.kind === 'object' && !value.pointer) {
        members.set(name, this.copyObject(value));
      } else members.set(name, isGroup(value) && value.byValue ? copyGroup(value) : value);
    }
    return { ...object, members, pointer: false };
  }

  private assignmentValue(node: Node, frame: Frame): Value {
    if (node.type === 'literal_element' || node.type === 'parenthesized_expression') {
      const inner = children(node)[0];
      return inner && this.assignmentValue(inner, frame);
    }
    const value = this.evaluate(node, frame);
    const loaded = node.type === 'identifier' || node.type === 'selector_expression';
    const dereferenced = node.type === 'unary_expression' && goOperator(node) === '*';
    if (isGroup(value) && (dereferenced || loaded && value.byValue)) return copyGroup(value);
    if (typeof value === 'object' && value.kind === 'object' && (dereferenced || loaded && !value.pointer)) {
      return this.copyObject(value);
    }
    return value;
  }

  private evaluate(node: Node, frame: Frame): Value {
    switch (node.type) {
      case 'interpreted_string_literal':
      case 'raw_string_literal': return goString(node.text);
      case 'parenthesized_expression':
      case 'literal_element': {
        const inner = children(node)[0];
        return inner && this.evaluate(inner, frame);
      }
      case 'unary_expression': {
        const operand = field(node, 'operand');
        if (!operand) return;
        const operator = goOperator(node);
        if (operator === '&') {
          if (['identifier', 'selector_expression', 'index_expression'].includes(operand.type)) {
            return { kind: 'address', target: operand, frame };
          }
          const value = this.evaluate(operand, frame);
          if (typeof value === 'object' && value.kind === 'object') value.pointer = true;
          return value;
        }
        if (operator === '*') return this.dereference(this.evaluate(operand, frame));
        // `!register(r)`, `-n`, `<-ch`: the operand still runs (a helper called in an if condition registers routes).
        this.evaluate(operand, frame);
        return;
      }
      case 'binary_expression': {
        const operator = field(node, 'operator')?.text;
        const left = this.evaluate(field(node, 'left')!, frame);
        if (operator === '&&' || operator === '||') {
          // Go evaluates the right operand only when the left one does not decide the result.
          const decided = this.truth(field(node, 'left')!, frame);
          if (decided === (operator === '||')) return;
          this.evaluate(field(node, 'right')!, decided === undefined ?
            { ...frame, conditional: true, guards: [...frame.guards, this.guard('branch', frame)] } : frame);
          return;
        }
        const right = this.evaluate(field(node, 'right')!, frame);
        if (operator !== '+') return;
        if (typeof left === 'string' && typeof right === 'string') return left + right;
        if (typeof left === 'string' && left.endsWith('/')) return left + '<?>';
        if (typeof right === 'string' && right.startsWith('/')) return '<?>' + right;
        return;
      }
      case 'identifier': {
        if (frame.locals.has(node.text)) return frame.locals.get(node.text);
        const imported = frame.file.imports.get(node.text);
        if (imported) return { kind: 'package', name: node.text, path: imported };
        const local = this.symbol(frame.file.pkg, node.text, node.text);
        const dotImport = frame.file.imports.get('.');
        return local ?? (dotImport ? this.symbol(dotImport, node.text, node.text) : undefined);
      }
      case 'selector_expression': {
        const base = this.dereference(this.evaluate(field(node, 'operand')!, frame));
        const name = field(node, 'field')!.text;
        if (typeof base === 'object') {
          if (base.kind === 'package') return this.symbol(base.path, name, `${base.name}.${name}`);
          if (base.kind === 'object') return this.member(base, name);
          // A field or method value of a library value, such as `authMiddleware.LoginHandler`.
          if (base.kind === 'reference' && base.external) return { kind: 'reference', name: text(node), external: `${base.external}.${name}` };
        }
        return;
      }
      case 'func_literal': return {
        kind: 'reference', name: `func literal at ${frame.file.path}:${site(frame, node).line}`,
        def: { file: frame.file, node }, closure: frame.locals
      };
      case 'composite_literal': {
        const type = field(node, 'type');
        const members = children(field(node, 'body'));
        if (type?.type === 'slice_type' || type?.type === 'array_type' ||
          this.packages.typeKey(frame.file, type) === ginModule + '#HandlersChain') {
          if (!members.some(member => member.type === 'keyed_element')) {
            // An element literal may elide its type (`[]*cli.Command{{Name: "serve"}}`): it has the element type.
            const element = type?.type === 'slice_type' || type?.type === 'array_type' ? field(type, 'element') : undefined;
            return { kind: 'sequence', values: members.map(member => {
              const inner = children(member)[0];
              return inner?.type === 'literal_value' && element ? this.literal(element, children(inner), frame) : this.evaluate(member, frame);
            }) };
          }
        }
        return type && this.literal(type, members, frame);
      }
      case 'call_expression': return this.call(node, frame);
      case 'type_assertion_expression': {
        const value = this.evaluate(field(node, 'operand')!, frame);
        // Only an engine held as itself passes an assertion to *gin.Engine. Any other assertion stays opaque.
        const engine = this.enginePointer(frame.file, field(node, 'type'));
        if (isGroup(value) && value.engine && !value.byValue && engine) return value;
        if (engine) {
          const registry = typeof value === 'object' && (value.kind === 'unset' || value.kind === 'reference' && value.external);
          // The unresolved engine may get middleware or routes that matched answers would miss.
          this.issue(frame, node, registry ? `Gin engine registry unresolved: ${text(node)} before an engine was set` :
            `Gin engine unresolved for ${text(node)}`);
        }
        return undefined;
      }
    }
  }

  // A composite literal of a declared struct type or a CLI command type.
  private literal(type: Node, members: Node[], frame: Frame): Value {
    const typeKey = this.packages.typeKey(frame.file, type);
    if (typeKey === cobraCommand) return this.command(members, frame);
    if (urfaveModule.test(typeKey.slice(0, typeKey.indexOf('#'))) && /#(?:App|Command)$/.test(typeKey)) {
      return { ...this.command(members, frame), type: typeKey };
    }
    const object = this.object(typeKey);
    if (!object) return;
    if (this.anchoring) object.guards = new Set(frame.guards.map(guard => guard.id));
    const keys = [...this.packages.types.get(object.type)!.fields.keys()];
    members.forEach((member, index) => {
      const key = children(field(member, 'key'))[0]?.text ?? keys[index];
      const value = field(member, 'value') ?? member;
      if (key) object.members.set(key, this.assignmentValue(value, frame));
    });
    return object;
  }

  private enginePointer(file: GoFile, type?: Node | null) {
    return type?.type === 'pointer_type' &&
      this.packages.resolveType(this.packages.typeKey(file, children(type)[0])) === `${ginModule}#Engine`;
  }

  // A cobra.Command literal. Hooks are kept as members; positional fields are not modeled.
  private command(members: Node[], frame: Frame): ObjectValue {
    const command: ObjectValue = { kind: 'object', type: cobraCommand, members: new Map(), commands: [] };
    for (const member of members) {
      const key = children(field(member, 'key'))[0]?.text;
      if (member.type !== 'keyed_element' || !key) command.opaque = true;
      else {
        command.members.set(key, this.assignmentValue(field(member, 'value')!, frame));
        this.unfollowedField(key, field(member, 'value')!, frame);
      }
    }
    return command;
  }

  private call(node: Node, frame: Frame): Value {
    const callee = field(node, 'function')!;
    const name = callee.type === 'selector_expression' ? field(callee, 'field')?.text : callee.text;
    if (name && /^(?:Run|Serve|ListenAndServe)/.test(name)) [this.served, this.servedEngines] = [true, this.engines.length];
    const receiver = callee.type === 'selector_expression' ?
      this.dereference(this.evaluate(field(callee, 'operand')!, frame)) : undefined;
    const args = children(field(node, 'arguments')).map(arg => {
      const spread = arg.type === 'variadic_argument';
      return { node: arg, spread, value: this.assignmentValue(spread ? children(arg)[0] : arg, frame) };
    });
    let target: Value;
    let method = '';
    if (callee.type === 'selector_expression') {
      method = field(callee, 'field')!.text;
      if (isGroup(receiver)) return this.groupCall(receiver, method, args, node, frame);
      if (isCommand(receiver)) return this.commandCall(receiver as ObjectValue, method, args, node, frame);
      if (isUrfave(receiver)) {
        if (/^Run(?:Context)?$/.test(method)) return this.executeUrfave(receiver as ObjectValue, node, frame);
        // Flag getters (c.String("addr")) and other accessors read the parsed command line: opaque values.
        if (/^(?:String|Bool|Int|Int64|Uint|Float64|Duration|StringSlice|Value|IsSet|Args|NArg)$/.test(method)) return;
        this.escapeArguments(args, frame, node, callee.text);
        (receiver as ObjectValue).opaque = true;
        return;
      }
      // A router a library hands out (`r := lib.Engine(); r.GET(...)`, in a file importing Gin): its routes are indexed on
      // an engine of unresolved origin. A call handed one of the analyzed engines (`p.Use(r)`) is not such a router.
      if (typeof receiver === 'object' && receiver.kind === 'reference' && receiver.external && !receiver.def &&
        registration.test(method) && !args.some(arg => isGroup(arg.value) || this.seededValue(arg.value, frame)) &&
        ([...frame.file.imports.values()].some(path => path.startsWith(ginModule)) || this.seededValue(receiver, frame))) {
        return this.groupCall(this.anchor(`${receiver.external}${receiver.call ?? ''}`, true, field(callee, 'operand')!, frame), method, args, node, frame);
      }
      if (typeof receiver === 'object' && receiver.kind === 'package' && receiver.path === cobraModule &&
        (method === 'OnInitialize' || method === 'OnFinalize')) {
        if (args.some(arg => arg.spread) || frame.guards.some(guard => guard.kind === 'branch')) this.cobraHooks.opaque = true;
        append(this.cobraHooks[method === 'OnInitialize' ? 'initializers' : 'finalizers'], args.map(arg => arg.value));
        return;
      }
      // A value the standard library returned (`template.ParseFiles(...)` then `t.Execute(w, data)`) is not a command. A
      // value from another module's package may be one (a wrapper returning the root command).
      const library = typeof receiver === 'object' && receiver.kind === 'reference' && !!receiver.external &&
        !receiver.external.slice(0, receiver.external.indexOf('#')).split('/')[0].includes('.');
      if (/^Execute(?:Context)?C?$/.test(method) && !isCommand(receiver) && !library &&
        [...frame.file.imports.values()].includes(cobraModule)) {
        // Its commands may add middleware to an engine that other matched routes share.
        this.issue(frame, node, `cobra command selection unresolved: ${text(callee)} is not a resolved cobra.Command`);
      }
      const accessor = /^(Get|Set)([A-Z]\w*)$/.exec(method);
      if (accessor && typeof receiver === 'object' && receiver.kind === 'reference' && receiver.external &&
        !receiver.def && receiver.call === undefined && !args.some(arg => arg.spread)) {
        const key = `${receiver.external}.${accessor[2]}`;
        const operand = text(field(callee, 'operand')!);
        if (accessor[1] === 'Get' && !args.length) return this.readCell(key, operand, accessor[2]);
        if (accessor[1] === 'Set' && args.length === 1 && this.writeCell(key, args[0].value, node, frame)) return;
      }
      if (typeof receiver === 'object' && receiver.kind === 'package' && receiver.path === ginModule) {
        if (method === 'New' || method === 'Default') {
          this.created.add(nodeKey(frame.file, node));
          const group: Group = { kind: 'group', path: '/', engine: true, layers: [], issues: [], routes: [], server: site(frame, node),
            origin: { guards: new Set(frame.guards.map(guard => guard.id)), calls: new Set(frame.invocations) },
            ...this.anchoring ? { anchored: { order: this.engines.length } } : {} };
          this.registries.push(group.routes);
          this.engines.push(group);
          if (method === 'Default') {
            group.layers = ['Logger', 'Recovery'].map(name => this.layer(
              { kind: 'reference', name: `gin.${name}` }, node, frame, 'engine-middleware', 'app', 'gin.Default()'
            )!);
          }
          if (args.length) this.issue(frame, node, 'Gin engine options unresolved', group);
          return group;
        }
        target = { kind: 'reference', name: `gin.${method}` };
      } else if (typeof receiver === 'object' && receiver.kind === 'package' && wireModule.test(receiver.path)) {
        // Wire provider sets and injector templates (wire.NewSet, wire.Build, wire.Struct) only declare providers for the
        // code generator. They never call them: the generated injector (wire_gen.go) does.
        return;
      } else if (typeof receiver === 'object' && receiver.kind === 'package' && urfaveModule.test(receiver.path) && method === 'NewApp') {
        return { kind: 'object', type: `${receiver.path}#App`, members: new Map(), commands: [], pointer: true };
      } else if (typeof receiver === 'object' && receiver.kind === 'package') {
        target = this.symbol(receiver.path, method, callee.text);
      } else if (typeof receiver === 'object' && receiver.kind === 'object') {
        target = this.member(receiver, method);
      } else if (typeof receiver === 'object' && receiver.kind === 'reference' && receiver.external) {
        // A method of a library value, such as `authMiddleware.MiddlewareFunc()`: its result is opaque but named.
        target = { kind: 'reference', name: text(callee), external: `${receiver.external}.${method}` };
      }
    } else {
      target = this.evaluate(callee, frame);
      const builtin = callee.type === 'identifier' && target === undefined && !frame.locals.has(callee.text) &&
        !this.declaredIn(frame.file.pkg, callee.text);
      if (builtin && (callee.text === 'make' || callee.text === 'append')) {
        const slice = this.sliceBuiltin(callee.text, args, node, frame);
        if (slice) return slice;
      }
      if (callee.type === 'identifier' && callee.text === 'new' && args.length === 1) {
        const object = this.object(this.packages.typeKey(frame.file, args[0].node));
        if (object) object.pointer = true;
        return object;
      }
    }
    const groups = args.map(arg => arg.value).filter(isGroup);
    if (typeof target === 'object' && target.kind === 'reference') {
      const def = target.def;
      const body = def && field(def.node, 'body');
      if (def && body && this.shouldInvoke(def, groups)) {
        const via = [...frame.via, `${text(node)} at ${frame.file.path}:${site(frame, node).line}`];
        // A call that cannot reach Gin, carries nothing that can, and writes nothing route registration reads is followed
        // only for its result, one call deep: its own calls of that kind are not followed. Its result is then a value of
        // its declared type.
        const follow = this.legacy || this.follows(def, target, args);
        const unused = ['expression_statement', 'go_statement', 'defer_statement'].includes(node.parent?.type ?? '');
        if (follow || !frame.idle && !unused) return this.invoke(def, args, target.receiver, { ...frame, via, idle: !follow }, target.closure);
        this.forget([target.receiver, ...args.map(arg => arg.value)], frame);
        this.forgetWrites(def, target, frame);
        return this.declaredResult(def) ?? { ...target, call: field(node, 'arguments') && text(field(node, 'arguments')!) };
      }
      this.escapeArguments(args, frame, node, callee.text);
      return { ...target, call: field(node, 'arguments') && text(field(node, 'arguments')!) };
    }
    this.escapeArguments(args, frame, node, callee.text);
    if (!receiver && registration.test(method)) {
      this.issue(frame, node, `Gin receiver unresolved for ${callee.text}`);
    }
  }

  // A router whose creation the analysis does not see: a library getter's result, or a router-typed parameter or field
  // given no known value. An engine is rooted at '/'; a group's prefix is unknown. Every route on it is partial.
  private readonly anchors = new Map<string, Group>();
  // Layers written at an unknown slot of a library prefix: they stay ahead of earlier entries when a branch is merged.
  private readonly fronted = new Set<number>();
  // `detached`: first met where it is written, not where it was obtained: guards there do not guard its creation.
  private anchor(key: string | undefined, engine: boolean, node: Node, frame: Frame, detached = false): Group {
    const known = key === undefined ? undefined : this.anchors.get(key);
    if (known) return known;
    const library = engine && key !== undefined ? this.libraryEngine(key) : undefined;
    // An engine a library built exists before the app touches it: guards where it is first met do not guard it. Every
    // getter of the same variable hands out the same engine.
    const shared = library && this.anchors.get(library.holder);
    if (shared) {
      this.anchors.set(key!, shared);
      return shared;
    }
    const origin: Origin = detached || library ? { guards: new Set(), calls: new Set() } :
      { guards: new Set(frame.guards.map(guard => guard.id)), calls: new Set(frame.invocations) };
    const group: Group = library ? this.seededEngine(library, origin, frame) :
      { kind: 'group', path: engine ? '/' : '/<?>', engine, layers: [], issues: [], routes: [], prefix: [], origin };
    if (key !== undefined) this.anchors.set(key, group);
    if (library) this.anchors.set(library.holder, group);
    this.registries.push(group.routes);
    this.engines.push(group);
    if (!library) this.issue(frame, node, 'engine origin unresolved', group);
    return group;
  }

  // The engine a getter's result is (`lib.GetEngine()`), when a required module builds it (see libraryEngine). `node`:
  // where it is first met, to anchor it there; without it, only an engine already anchored or one that would be.
  private seededValue(value: Value, frame: Frame, node?: Node): Group | undefined {
    if (typeof value !== 'object' || value.kind !== 'reference' || !value.external || value.def) return;
    const key = `${value.external}${value.call ?? ''}`;
    if (!/^[^#]+#\w+\(\)$/.test(key)) return;
    const known = this.anchors.get(key);
    if (known) return known;
    if (!this.libraryEngine(key)) return;
    return node ? this.anchor(key, true, node, frame, true) : { kind: 'group', path: '/', engine: true, layers: [], issues: [], routes: [],
      origin: { guards: new Set(), calls: new Set() } };
  }

  // The engine a required module builds and the app gets from its getter (`lib.GetEngine()`, the anchor key
  // `<pkg>#<function>()`), when its source is on disk and the constructor the app's entry path calls is the only one.
  private readonly libraryEngines = new Map<string, LibraryEngine | undefined>();
  private libraryEngine(key: string): LibraryEngine | undefined {
    if (this.libraryEngines.has(key)) return this.libraryEngines.get(key);
    const match = /^([^#]+)#(\w+)\(\)$/.exec(key);
    const found = match && !this.packages.sourcePackages(match[1]).length ?
      libraryEngine(this.packages, match[1], match[2], (pkg, name) => this.calledFromEntry(pkg, name)) : undefined;
    this.libraryEngines.set(key, found);
    return found;
  }

  // Whether a node is `<alias>.<name>()`, a call of a getter of an engine a required module builds (see libraryEngine):
  // code naming it may add routes or middleware to that engine, in a file importing Gin or not.
  private libraryGetter(file: GoFile, node: Node) {
    const callee = node.type === 'call_expression' && !children(field(node, 'arguments')).length ? field(node, 'function') : undefined;
    const operand = callee?.type === 'selector_expression' ? field(callee, 'operand') : undefined;
    const pkg = operand?.type === 'identifier' ? file.imports.get(operand.text) : undefined;
    if (!pkg || pkg.startsWith(ginModule) || this.packages.sourcePackages(pkg).length) return false;
    const key = `${pkg}#${field(callee!, 'field')!.text}`;
    if (!this.engineGetters.has(key)) this.engineGetters.set(key, !!engineHolder(this.packages, pkg, field(callee!, 'field')!.text));
    return this.engineGetters.get(key)!;
  }
  private readonly engineGetters = new Map<string, boolean>();

  // Whether a function the walk from main entered calls `<alias>.<name>(...)` of that package (found from the source
  // text of the files importing it), wherever in it.
  private calledFromEntry(pkg: string, name: string) {
    for (const file of this.packages.files) {
      for (const [alias, path] of file.imports) {
        if (path !== pkg || !/^\w+$/.test(alias)) continue;
        for (const match of this.source(file).matchAll(new RegExp(`(?<![\\w.])${alias}\\s*\\.\\s*${name}\\s*\\(`, 'g'))) {
          const selector = file.tree.rootNode.descendantForIndex(match.index!)?.parent;
          const call = selector?.parent;
          if (selector?.type !== 'selector_expression' || call?.type !== 'call_expression' || !field(call, 'function')?.equals(selector)) continue;
          const fn = enclosingFunction(call);
          if (fn && this.entered.has(nodeKey(file, fn))) return true;
        }
      }
    }
    return false;
  }

  // The library's constructor entries start the engine's handler list, ahead of everything the app adds. An entry
  // added in a branch of the constructor is conditional, and positions after it are unknown.
  private seededEngine(library: LibraryEngine, origin: Origin, frame: Frame): Group {
    const group: Group = { kind: 'group', path: '/', engine: true, layers: [], issues: [], routes: [], origin, server: library.server,
      seeded: new Map(), engineNote: library.note };
    for (const entry of library.entries) {
      const id = this.raw.push({ guards: entry.cond ? [this.guard('branch', frame)] : [], layer: { file: entry.file, line: entry.line,
        kind: 'engine-middleware', scope: 'app', name: entry.name, call: entry.call, via: [`lib ${library.module}`, entry.via] } }) - 1;
      group.layers.push(id);
      group.seeded!.set(id, { runtime: entry.runtime, label: `${entry.name}${entry.call ?? ''} from ${entry.file}:${entry.line}` });
      if (entry.cond) group.inexact = true;
    }
    for (const issue of library.issues) {
      this.routerIssues.push(issue);
      group.issues.push(issue);
    }
    return group;
  }

  // cobra.Command methods. AddCommand builds the command tree and Execute* runs the hooks of the selected command.
  private commandCall(command: ObjectValue, method: string, args: Argument[], node: Node, frame: Frame): Value {
    if (method === 'AddCommand') {
      if (frame.guards.some(guard => guard.kind === 'branch')) command.opaque = true;
      for (const arg of args) {
        const values = !arg.spread ? [arg.value] :
          typeof arg.value === 'object' && arg.value.kind === 'sequence' ? arg.value.values : [undefined];
        for (const child of values) {
          if (!isCommand(child) || this.cobraParents.has(child as ObjectValue)) command.opaque = true;
          else {
            command.commands!.push(child as ObjectValue);
            this.cobraParents.set(child as ObjectValue, command);
          }
        }
      }
      return;
    }
    if (/^Execute(?:Context)?C?$/.test(method)) return this.executeCommand(command, node, frame);
    this.escapeArguments(args, frame, node, field(node, 'function')!.text);
    return undefined;
  }

  // Cobra runs one command per process, chosen from os.Args. The hooks of the only runnable command whose hooks can
  // reach Gin run as entries, in the order of Command.execute (cobra v1.8.1 command.go:925-1014): initializers, the
  // nearest PersistentPreRun(E), PreRun(E), RunE or Run, PostRun(E), the nearest PersistentPostRun(E), then
  // finalizers (deferred). Each E variant takes precedence over the plain hook of the same stage.
  private executeCommand(start: ObjectValue, node: Node, frame: Frame): Value {
    this.cobraExecuted = true;
    let root = start;
    while (this.cobraParents.has(root)) root = this.cobraParents.get(root)!;
    const tree: ObjectValue[] = [];
    const visit = (command: ObjectValue) => {
      if (tree.includes(command)) return;
      tree.push(command);
      command.commands!.forEach(visit);
    };
    visit(root);
    const unresolved = (reason: string): Value => {
      this.issue(frame, node, `cobra command selection unresolved: ${reason}`);
      return undefined;
    };
    if (this.cobraHooks.opaque || tree.some(command => command.opaque)) return unresolved('command tree or hooks unresolved');
    if (this.packages.files.some(file => file.tree.rootNode.text.includes('EnableTraverseRunHooks'))) {
      return unresolved('EnableTraverseRunHooks');
    }
    const hook = (command: ObjectValue, name: string) =>
      command.members.has(name + 'E') ? name + 'E' : command.members.has(name) ? name : undefined;
    const nearest = (command: ObjectValue, name: string) => {
      for (let current: ObjectValue | undefined = command; current; current = this.cobraParents.get(current)) {
        const found = hook(current, name);
        if (found) return { command: current, name: found };
      }
    };
    const chain = (command: ObjectValue) => [
      ...this.cobraHooks.initializers.map(value => ({ label: 'cobra.OnInitialize', value })),
      ...[nearest(command, 'PersistentPreRun'), ...['PreRun', 'Run', 'PostRun'].map(stage => {
        const name = hook(command, stage);
        return name ? { command, name } : undefined;
      }), nearest(command, 'PersistentPostRun')].filter(entry => entry !== undefined)
        .map(entry => ({ label: entry.name, value: entry.command.members.get(entry.name) })),
      ...this.cobraHooks.finalizers.map(value => ({ label: 'cobra.OnFinalize', value }))
    ];
    const use = (command: ObjectValue) => {
      const value = command.members.get('Use');
      return typeof value === 'string' ? value.split(' ')[0] : undefined;
    };
    const runnable = tree.filter(command => command.members.has('Run') || command.members.has('RunE'));
    // A root command that runs is the one cobra runs without arguments.
    return this.runCommands(runnable.map(command => ({
      command, name: use(command), root: command === root,
      hooks: chain(command).map(({ label, value }) => ({ label, value, via: `cobra ${use(command) ? `"${use(command)}" ` : ''}${label}` })),
      args: (label: string) => label.startsWith('cobra.') ? [] : [{ value: command, node }, { value: undefined, node }]
    })), 'cobra', node, frame, this.declaresFlags());
  }

  // urfave/cli: Run parses os.Args and runs one command. Without arguments the root Action runs; a subcommand runs the
  // Before hooks from the root down, its Action, then the After hooks back up (cli v2 command.go, v3 command_run.go).
  private executeUrfave(root: ObjectValue, node: Node, frame: Frame): Value {
    this.cobraExecuted = true;
    const entries: { path: ObjectValue[] }[] = [];
    let opaque = !!root.opaque;
    const visit = (command: ObjectValue, path: ObjectValue[]) => {
      if (path.includes(command)) return;
      const current = [...path, command];
      entries.push({ path: current });
      for (const key of ['Commands', 'Subcommands']) {
        if (!command.members.has(key)) continue;
        const children = command.members.get(key);
        const values = typeof children === 'object' && children.kind === 'sequence' ? children.values : [undefined];
        for (const child of values.map(value => this.dereference(value))) {
          if (!isUrfave(child) || (child as ObjectValue).opaque) opaque = true;
          else visit(child as ObjectValue, current);
        }
      }
    };
    visit(root, []);
    if (opaque) {
      this.issue(frame, node, `CLI command selection unresolved: ${text(field(node, 'function')!)} command tree unresolved`);
      return undefined;
    }
    const name = (command: ObjectValue) => {
      const value = command.members.get('Name');
      return typeof value === 'string' ? value : undefined;
    };
    return this.runCommands(entries.filter(({ path }) => path.at(-1)!.members.has('Action')).map(({ path }) => {
      const command = path.at(-1)!;
      const label = command === root ? 'root' : `"${name(command) ?? '?'}"`;
      const hooks = [
        ...path.filter(entry => entry.members.has('Before')).map(entry => ({ label: 'Before', value: entry.members.get('Before') })),
        { label: 'Action', value: command.members.get('Action') },
        ...[...path].reverse().filter(entry => entry.members.has('After')).map(entry => ({ label: 'After', value: entry.members.get('After') }))
      ].map(hook => ({ ...hook, via: `cli ${label} ${hook.label}` }));
      return { command, name: command === root ? undefined : name(command), root: command === root, hooks, args: () => [] };
    }), 'CLI', node, frame, entries.some(({ path }) => path.at(-1)!.members.has('Flags')) || this.declaresFlags());
  }

  // Whether the analyzed source may declare command-line flags: the flag or pflag package, a cobra Flags() or
  // PersistentFlags() call, or a Flags field. Over-approximates; a match only keeps CLI route paths unresolved.
  private flagsDeclared?: boolean;
  private declaresFlags() {
    this.flagsDeclared ??= this.packages.files.some(file =>
      [...file.imports.values()].some(path => path === 'flag' || path === 'github.com/spf13/pflag') ||
      /\.(?:Persistent)?Flags\(\)|\bFlags\s*:/.test(file.tree.rootNode.text));
    return this.flagsDeclared;
  }

  // Runs the hooks of the CLI command that registers routes. Only the commands whose hooks may reach Gin count: a hook
  // that only loads configuration (a root PersistentPreRunE every command inherits) selects none. When several do, the
  // one that runs depends on os.Args: each runs on its own state, its routes carry the command, and the default command
  // (a runnable root) or else the only one named like a server command is preferred.
  private runCommands(commands: CliCommand[], kind: 'cobra' | 'CLI', node: Node, frame: Frame, flagged: boolean): Value {
    const reaches = (value: Value) => typeof value !== 'object' || value.kind !== 'reference' || !value.def || (this.legacy ?
      value.receiver !== undefined || this.carries([...value.closure?.values() ?? []]) || this.reachesGin(value.def) :
      this.mayRegister(value));
    const selected = commands.filter(command => command.hooks.some(hook => reaches(hook.value)));
    const callee = text(field(node, 'function')!);
    if (!selected.length) {
      this.hint(frame, node, `${kind} command selection unresolved: no command of ${callee} reaches Gin`);
      return undefined;
    }
    const run = (command: CliCommand) => {
      for (const { label, value, via: hop } of command.hooks) {
        if (typeof value !== 'object' || value.kind !== 'reference' || !value.def || !field(value.def.node, 'body')) {
          this.issue(frame, node, `${kind} ${label} hook unresolved`);
          continue;
        }
        const via = [...frame.via, `${text(node)} at ${frame.file.path}:${site(frame, node).line}`, hop];
        this.invoke(value.def, command.args(label), value.receiver, { ...frame, via, flagged: frame.flagged || flagged, idle: false }, value.closure);
      }
    };
    if (selected.length === 1) {
      run(selected[0]);
      return undefined;
    }
    const roots = selected.filter(command => command.root);
    const named = selected.filter(command => command.name && serverCommands.has(command.name));
    const preferred = roots.length === 1 ? roots[0] : named.length === 1 ? named[0] : undefined;
    const reason = `${kind} command selection unresolved: ${selected.length} commands may register routes`;
    const issue = { ...site(frame, node), reason };
    // Engines and package-level values that exist before the commands run; each command starts from them.
    const globals = new Map(this.global);
    const engines = this.engines.map(group => ({ group, layers: [...group.layers], issues: [...group.issues] }));
    const [served, servedEngines] = [this.served, this.servedEngines];
    for (const command of selected) {
      [this.served, this.servedEngines] = [served, servedEngines];
      this.global.clear();
      for (const [key, value] of globals) this.global.set(key, value);
      for (const { group, layers, issues } of engines) Object.assign(group, { layers: [...layers], issues: [...issues] });
      const start = this.index.endpoints.length;
      run(command);
      const label = command.root ? '(default)' : command.name ?? '?';
      const ids: number[] = [];
      for (const endpoint of this.index.endpoints.slice(start)) {
        endpoint.command = { name: label, site: site(frame, node), preferred: command === preferred || undefined };
        ids.push(endpoint.id);
      }
      if (ids.length) this.index.issues.push({ ...issue, endpoints: ids });
      // Only engines are restored between commands. Groups of an engine built before the commands are shared, so
      // middleware one command adds to them may show for another.
      if (ids.length && engines.length) this.index.issues.push({ ...issue, endpoints: ids,
        reason: `${kind} commands share a Gin router built before them; middleware of another command may show` });
    }
    this.hint(frame, node, reason);
    return undefined;
  }

  // A library getter read before any setter call: a nil check guarding the setter may consume it.
  private readCell(key: string, receiver: string, suffix: string): Value {
    const cell = this.cells.get(key) ?? { reads: [] };
    this.cells.set(key, cell);
    if (cell.poisoned) return;
    if (cell.value) return cell.value;
    const read: Unset = { kind: 'unset', cell: key, receiver, suffix, checked: false };
    cell.reads.push(read);
    return read;
  }

  // A library setter called with an engine. The pair holds that engine only when the setter runs exactly once, outside
  // any undecided branch, with an engine from gin.New() or gin.Default(), and no earlier read used the empty value
  // except a nil check that guards this setter. Returns false for setters unrelated to engines.
  private writeCell(key: string, value: Value, node: Node, frame: Frame) {
    const cell = this.cells.get(key) ?? { reads: [] };
    if (!isGroup(value) && !cell.value) return false;
    this.cells.set(key, cell);
    if (cell.poisoned) {
      if (isGroup(value)) this.issue(frame, node, 'Gin engine registry unresolved', value);
      return true;
    }
    if (isGroup(value) && value.engine && !value.byValue && !cell.value &&
      !frame.guards.some(guard => guard.kind === 'branch' && !guard.library) && cell.reads.every(read => read.checked)) {
      cell.value = value;
      return true;
    }
    cell.poisoned = true;
    this.issue(frame, node, 'Gin engine registry unresolved');
    return true;
  }

  // make([]T, 0) for a package-level slice and `X = append(X, ...)` in an init() of X's package, when every use of X
  // is such an append or a range over it. Other slices stay opaque.
  private sliceBuiltin(name: string, args: Argument[], node: Node, frame: Frame): Value {
    if (name === 'make') {
      const spec = node.parent?.parent;
      const names = spec?.type === 'var_spec' ? fields(spec, 'name') : [];
      const index = children(field(spec!, 'value')).findIndex(value => value.equals(node));
      const key = names[index] && `${frame.file.pkg}#${names[index].text}`;
      if (key && args[0]?.node.type === 'slice_type' && args[1]?.node.text === '0' && args.length <= 3 &&
        this.packages.globals.get(key)?.node.equals(spec!) && this.sliceSafe(key)) return { kind: 'sequence', values: [] };
      return;
    }
    const first = args[0];
    const def = frame.calls.at(-1);
    if (!first || first.spread || first.node.type !== 'identifier' || frame.locals.has(first.node.text)) return;
    const key = `${frame.file.pkg}#${first.node.text}`;
    if (def?.node.type !== 'function_declaration' || field(def.node, 'name')?.text !== 'init' || def.file.pkg !== frame.file.pkg ||
      frame.guards.some(guard => guard.kind === 'branch') || !this.sliceSafe(key)) return;
    const current = this.globalValue(key);
    if (typeof current !== 'object' || current.kind !== 'sequence') return;
    const values = [...current.values];
    for (const arg of args.slice(1)) {
      if (!arg.spread) values.push(arg.value);
      else if (typeof arg.value === 'object' && arg.value.kind === 'sequence') append(values, arg.value.values);
      else return;
    }
    return { kind: 'sequence', values };
  }

  // Every mention of a package-level slice variable is `X = append(X, ...)` as a top-level statement of an init()
  // in its own package (in a file without build constraints), or the operand of a range clause.
  private sliceSafe(key: string): boolean {
    const known = this.sliceSafety.get(key);
    if (known !== undefined) return known;
    const [pkg, name] = [key.slice(0, key.indexOf('#')), key.slice(key.indexOf('#') + 1)];
    const binding = this.packages.globals.get(key);
    let safe = !!binding && binding.node.type === 'var_spec' && !this.packages.variant.has(key) &&
      fields(binding.node, 'name').length === 1;
    const ranged = (node: Node) => node.parent?.type === 'range_clause' && field(node.parent, 'right')?.equals(node);
    for (const file of this.packages.files) {
      if (!safe) break;
      if (file.pkg !== pkg && [...file.imports].some(([alias, path]) => alias === '.' && path === pkg)) safe = false;
      const stack = [file.tree.rootNode];
      while (stack.length && safe) {
        const node = stack.pop()!;
        stack.push(...children(node));
        if (file.pkg !== pkg) {
          const operand = node.type === 'selector_expression' ? field(node, 'operand') : undefined;
          if (operand?.type === 'identifier' && file.imports.get(operand.text) === pkg && field(node, 'field')?.text === name &&
            !ranged(node)) safe = false;
          continue;
        }
        if (node.type !== 'identifier' || node.text !== name || binding!.node.equals(node.parent!)) continue;
        let outermost: Node | undefined;
        for (let current: Node | null = node; current; current = current.parent) {
          if (['function_declaration', 'method_declaration', 'func_literal'].includes(current.type)) outermost = current;
        }
        if (!outermost || declares(outermost, name)) safe = false;
        else if (!ranged(node) && !this.initAppend(node, outermost, file)) safe = false;
      }
    }
    this.sliceSafety.set(key, safe);
    return safe;
  }

  // What the elements of a package-level slice can be, from its declared type, its composite literal or make([]T) type:
  // 'router' when a type involved names a Gin router or is unknown (an interface, a library type), 'function' for
  // function types that take no router (they may still reach a package-level engine), and 'inert' otherwise.
  private sliceElement(binding: Binding): 'router' | 'function' | 'inert' {
    const value = binding.value;
    const literal = value?.type === 'composite_literal' ? field(value, 'type') :
      value?.type === 'call_expression' && field(value, 'function')?.text === 'make' ? children(field(value, 'arguments'))[0] : undefined;
    const slice = field(binding.node, 'type') ?? literal;
    if (slice?.type !== 'slice_type' && slice?.type !== 'array_type') return 'router';
    const builtin = /^(?:bool|byte|rune|string|error|u?int(?:8|16|32|64)?|uintptr|float(?:32|64)|complex(?:64|128))$/;
    const seen = new Set<string>();
    let kind: 'router' | 'function' | 'inert' = 'inert';
    const element = field(slice, 'element');
    if (!element) return 'router';
    const stack: Declaration[] = [{ file: binding.file, node: element }];
    while (stack.length) {
      const { file, node } = stack.pop()!;
      if (node.type === 'interface_type' || node.type === 'type_identifier' && node.text === 'any') return 'router';
      if (node.type === 'function_type') kind = 'function';
      if (node.type !== 'type_identifier' && node.type !== 'qualified_type') {
        stack.push(...children(node).map(child => ({ file, node: child })));
        continue;
      }
      if (node.type === 'type_identifier' && builtin.test(node.text)) continue;
      const type = this.packages.resolveType(this.packages.typeKey(file, node));
      if (seen.has(type)) continue;
      seen.add(type);
      const pkg = type.slice(0, type.indexOf('#'));
      if (ginType.has(type)) return 'router';
      if (pkg.startsWith(ginModule)) continue;
      const declared = this.packages.typeNodes.get(type);
      if (declared) stack.push(declared);
      // A library type (outside the analyzed source) is unknown. Standard library types hold no router.
      else if (pkg.split('/')[0].includes('.') || !pkg) return 'router';
    }
    return kind;
  }

  // Whether a package-level slice may hold a function that reaches Gin. Every value it is declared with or appended
  // anywhere must be a declared function or closure that cannot reach Gin; any other use of the slice may store one.
  private sliceReaches(key: string): boolean {
    const [pkg, name] = [key.slice(0, key.indexOf('#')), key.slice(key.indexOf('#') + 1)];
    const binding = this.packages.globals.get(key);
    if (!binding) return true;
    const reaches = (file: GoFile, node: Node): boolean => {
      if (node.type === 'func_literal') return this.reachesGin({ file, node });
      // A struct or slice literal such as `check{"db", ping}` stores what its elements store. Constants store nothing.
      if (node.type === 'composite_literal') return children(field(node, 'body')).some(element => {
        const inner = element.type === 'keyed_element' ? field(element, 'value') : element;
        return !inner || reaches(file, children(inner)[0] ?? inner);
      });
      if (/^(?:interpreted_string_literal|raw_string_literal|int_literal|float_literal|rune_literal|nil|true|false)$/.test(node.type)) {
        return false;
      }
      let def: Declaration | undefined;
      if (node.type === 'identifier') def = this.packages.functions.get(`${file.pkg}#${node.text}`);
      else if (node.type === 'selector_expression' && field(node, 'operand')?.type === 'identifier') {
        const imported = file.imports.get(field(node, 'operand')!.text);
        def = imported ? this.packages.functions.get(`${imported}#${field(node, 'field')?.text}`) : undefined;
      }
      return !def || this.reachesGin(def);
    };
    const value = binding.value;
    if (value?.type === 'composite_literal') {
      if (children(field(value, 'body')).some(element => element.type === 'keyed_element' ||
        reaches(binding.file, children(element)[0] ?? element))) return true;
    } else if (value && !(value.type === 'call_expression' && field(value, 'function')?.text === 'make')) return true;
    for (const file of this.packages.files) {
      const stack = [file.tree.rootNode];
      while (stack.length) {
        const node = stack.pop()!;
        stack.push(...children(node));
        let mention = false;
        if (file.pkg === pkg) mention = node.type === 'identifier' && node.text === name && !binding.node.equals(node.parent!);
        else if (node.type === 'selector_expression' && field(node, 'field')?.text === name) {
          const operand = field(node, 'operand');
          mention = operand?.type === 'identifier' && file.imports.get(operand.text) === pkg;
        }
        if (!mention || node.parent?.type === 'range_clause' && field(node.parent, 'right')?.equals(node)) continue;
        const list = node.parent;
        const call = list?.type === 'argument_list' ? list.parent : undefined;
        if (call?.type === 'call_expression' && field(call, 'function')?.text === 'append' && children(list!)[0]?.equals(node)) {
          if (children(list!).slice(1).some(arg => arg.type === 'variadic_argument' || reaches(file, arg))) return true;
          continue;
        }
        // The target of `X = append(X, ...)`: the appended values are checked at the append.
        const statement = list?.parent;
        const right = statement?.type === 'assignment_statement' ? children(field(statement, 'right')) : [];
        if (list?.type === 'expression_list' && field(statement!, 'left')?.equals(list) && right.length === 1 &&
          right[0].type === 'call_expression' && field(right[0], 'function')?.text === 'append' &&
          children(field(right[0], 'arguments'))[0]?.text === node.text) continue;
        return true;
      }
    }
    return false;
  }

  private initAppend(node: Node, init: Node, file: GoFile) {
    if (init.type !== 'function_declaration' || field(init, 'name')?.text !== 'init' || constrained(file)) return false;
    // The mention is either the assignment target or the first append argument of the same statement.
    const statement = node.parent?.type === 'argument_list' ? node.parent.parent?.parent?.parent : node.parent?.parent;
    const body = statement?.parent?.parent;
    if (statement?.type !== 'assignment_statement' || field(statement, 'operator')?.text !== '=' ||
      body?.type !== 'block' || !body.parent?.equals(init)) return false;
    const left = children(field(statement, 'left'));
    const right = children(field(statement, 'right'));
    const call = right[0];
    const args = call?.type === 'call_expression' ? children(field(call, 'arguments')) : [];
    return left.length === 1 && right.length === 1 && left[0].text === node.text &&
      field(call, 'function')?.text === 'append' && args[0]?.type === 'identifier' && args[0].text === node.text &&
      (left[0].equals(node) || args[0].equals(node));
  }

  private escapeArguments(args: Argument[], frame: Frame, node: Node, callee: string) {
    const seen = new Set<object>();
    const escape = (given: Value) => {
      if (typeof given !== 'object' || seen.has(given)) return;
      seen.add(given);
      // A library's engine handed on (`p.Use(lib.GetEngine())`), as one the app built.
      const value = this.seededValue(given, frame, node) ?? given;
      if (isGroup(value)) {
        // The literal prefix the call can add routes under: the group's, joined with a literal path argument.
        const path = args.map(arg => /^(?:interpreted|raw)_string_literal$/.test(arg.node.type) ? literal(arg.node) : undefined)
          .find(path => path?.startsWith('/'));
        const known = joinGin(value.path, path ?? '').split('/');
        const end = known.findIndex(segment => /[<:*{]/.test(segment));
        const prefix = (end < 0 ? known : known.slice(0, end)).join('/').replace(/\/$/, '');
        this.issue(frame, node, `unresolved registration call ${callee}`, value, prefix || undefined);
      } else if (isCommand(value) || isUrfave(value)) {
        (value as ObjectValue).opaque = true;
      } else if (value.kind === 'reference' && value.def && value.call === undefined && !value.external && callee !== 'append' &&
        this.mayRegister(value)) {
        // A function that may register routes or middleware, handed to code outside the analysis (`lib.Serve(run)`,
        // `once.Do(func() { r.Use(m) })`). It may run at any time, so every answer is partial, matched or not.
        this.issue(frame, node, `Gin registration function ${value.name} passed to ${callee} unresolved`);
        // The library may call it there (a lifecycle hook, a run or init callback): it is followed as possibly called, in
        // argument order, with unknown arguments. What it registers is conditional and the answer stays partial.
        if (field(value.def.node, 'body')) {
          const via = [...frame.via, `${callee}(...) at ${frame.file.path}:${site(frame, node).line}`];
          const guards = [...frame.guards, { ...this.guard('branch', frame), library: true }];
          this.invoke(value.def, [], value.receiver, { ...frame, via, guards, conditional: true, idle: false, library: true }, value.closure);
        }
      } else if (value.kind === 'address') {
        escape(this.evaluate(value.target, value.frame));
        this.assign(value.target, undefined, { ...value.frame, conditional: frame.conditional }, false);
      } else if (value.kind === 'object') {
        for (const member of value.members.values()) escape(member);
        if (value.pointer) value.members.clear();
      } else if (value.kind === 'sequence') {
        for (const item of value.values) escape(item);
        value.values.fill(undefined);
      }
    };
    for (const arg of args) {
      // A literal of a library type (`lib.Config{Run: serve}`) keeps no value: its function-valued fields still escape.
      let literal: Node | undefined = arg.node;
      if (literal.type === 'unary_expression') literal = field(literal, 'operand') ?? undefined;
      if (arg.value === undefined && literal?.type === 'composite_literal') {
        for (const member of children(field(literal, 'body'))) {
          const inner = member.type === 'keyed_element' ? children(field(member, 'value'))[0] ?? field(member, 'value') : undefined;
          if (inner && ['func_literal', 'identifier', 'selector_expression'].includes(inner.type)) escape(this.evaluate(inner, frame));
        }
      } else escape(arg.value);
    }
  }

  // Whether a function value handed to unanalyzed code may add routes or middleware. Its declaration reaches Gin, or it
  // captures or is bound to an engine. A captured engine only served or stopped (`r.Run()`, `srv.ListenAndServe()`) adds none.
  private mayRegister(value: Reference) {
    const def = value.def!;
    const engines = (held: Value) => this.reachable([held]).size > 0 ||
      typeof held === 'object' && held.kind === 'reference' && !!held.def && held.call === undefined && this.reachesGin(held.def);
    const name = (def.node.type === 'func_literal' ? '' : field(def.node, 'name')?.text) ?? '';
    if (def.node.type !== 'func_literal') return this.reachesGin(def) || !serving.test(name) && engines(value.receiver);
    return this.scanMayRegister(def.file, children(def.node), value.closure);
  }

  // A command field the CLI does not run through followed hooks (a flag Action, cobra Args). When one of its callbacks
  // may reach Gin (captures an engine, or names code that reaches Gin), it may add middleware or routes before the server
  // runs: every answer is partial.
  private unfollowedField(key: string, value: Node, frame: Frame) {
    if (followedFields.has(key) || !this.scanMayRegister(frame.file, [value], frame.locals, true)) return;
    this.issue(frame, value, `CLI callback unresolved: ${key} of a command is not followed and may reach Gin`);
  }

  // Whether code under the given nodes may add routes or middleware: an identifier holding an engine in the closure, or a
  // name whose declaration reaches Gin. Calls that only serve or stop a router do not count. With `values`, the keys of
  // keyed elements (struct field names) are skipped.
  private scanMayRegister(file: GoFile, nodes: Node[], closure?: Map<string, Value>, values = false) {
    const engines = (held: Value) => this.reachable([held]).size > 0 ||
      typeof held === 'object' && held.kind === 'reference' && !!held.def && held.call === undefined && this.reachesGin(held.def);
    const stack = [...nodes];
    while (stack.length) {
      const node = stack.pop()!;
      const call = node.parent;
      if (values && node.type === 'keyed_element') {
        const inner = field(node, 'value');
        if (inner) stack.push(inner);
        continue;
      }
      // A serve call on a captured router adds nothing. On any other value (`dev.Run()` on a package-level or local
      // value) it is skipped only when no method of that name is declared in the analyzed source: a user Run may build
      // a router.
      const operand = node.type === 'selector_expression' ? field(node, 'operand') : undefined;
      // A package function such as `install.Run(path)` is not a serve call on a value.
      const pkg = operand?.type === 'identifier' && !closure?.has(operand.text) && file.imports.has(operand.text);
      if (operand?.type === 'identifier' && !pkg && serving.test(field(node, 'field')!.text) && call?.type === 'call_expression' &&
        field(call, 'function')?.equals(node) && (isGroup(closure?.get(operand.text)) || !this.methods(field(node, 'field')!.text).length)) {
        continue;
      }
      if (node.type === 'identifier' && closure?.has(node.text)) {
        if (engines(closure.get(node.text))) return true;
        continue;
      }
      if (node.type === 'identifier' || node.type === 'selector_expression' || node.type === 'type_identifier' ||
        node.type === 'qualified_type') {
        if (this.reachesGin({ file, node })) return true;
        if (node.type !== 'selector_expression') continue;
      }
      stack.push(...children(node));
    }
    return false;
  }

  // Whether values handed to a call can register routes or middleware: an engine or group, or a function value (a closure,
  // a method value, a declared function) that may, held directly or inside a struct, slice or pointed-to variable.
  private carriesRelevant(values: Value[]): boolean {
    const seen = new Set<object>();
    const stack = [...values];
    while (stack.length) {
      const value = stack.pop();
      if (typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      if (isGroup(value)) return true;
      if (value.kind === 'reference') {
        if (value.def && value.call === undefined && !value.external && this.mayRegister(value)) return true;
        stack.push(value.receiver);
      } else if (value.kind === 'object') append(stack, value.members.values());
      else if (value.kind === 'sequence') append(stack, value.values);
      else if (value.kind === 'address') stack.push(this.evaluate(value.target, value.frame));
    }
    return false;
  }

  // Whether a call is followed for what it may register: its code reaches Gin or writes a package-level value that
  // registration reads, it is handed something that may register, or its result is a CLI command or a string (a route
  // prefix) whose value matters to registration.
  private follows(def: Declaration, target: Reference, args: Argument[]) {
    if (this.reach.invokes(def) || this.carriesRelevant([target.receiver, ...args.map(arg => arg.value)])) return true;
    // A closure handed the address of a value, such as a functional option applied to a configuration struct, may set the
    // fields registration reads.
    if (this.anchoring && def.node.type === 'func_literal' && args.some(arg => typeof arg.value === 'object' && arg.value.kind === 'address')) return true;
    if (def.node.type === 'func_literal') return this.mayRegister(target);
    const result = field(def.node, 'result');
    const types = result?.type === 'parameter_list' ? children(result).map(param => field(param, 'type')) : [result];
    return types.some(type => type?.type === 'type_identifier' && type.text === 'string' && !this.declaredIn(def.file.pkg, 'string') ||
      !!type && isCliType(this.packages.resolveType(this.packages.typeKey(def.file, type))));
  }

  // A call that was not followed may write through pointers it was handed: those values become unknown. Engines,
  // groups and CLI commands are never handed to such a call (see follows), so nothing tracked for routes is lost.
  private forget(values: Value[], frame: Frame) {
    const seen = new Set<object>();
    const stack = [...values];
    while (stack.length) {
      const value = stack.pop();
      if (typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      if (value.kind === 'address') this.assign(value.target, undefined, { ...value.frame, conditional: frame.conditional }, false);
      else if (value.kind === 'object' && !isCommand(value) && !isUrfave(value)) {
        append(stack, value.members.values());
        if (value.pointer) value.members.clear();
      }
    }
  }

  // A call that was not followed may also write what Go lets it write without a pointer value: a pointer-receiver method
  // called on an addressable struct value (`opts := Default(); opts.AddFlags(fs)`) takes its address, and a closure writes
  // the locals it captures. Those become unknown unless the body provably never writes them (see writtenNames).
  private forgetWrites(def: Declaration, target: Reference, frame: Frame) {
    const body = field(def.node, 'body');
    if (!body) return;
    const clear = (value: Value) => {
      const object = this.dereference(value);
      if (typeof object !== 'object' || object.kind !== 'object' || isCommand(object) || isUrfave(object)) return false;
      this.forget([object], frame);
      object.members.clear();
      return true;
    };
    const recv = children(field(def.node, 'receiver'))[0];
    if (recv && this.packages.isPointer(def.file, field(recv, 'type'))) {
      const names = fields(recv, 'name').map(name => name.text);
      if (this.writtenNames(body, names, true).size) clear(target.receiver);
    }
    const closure = target.closure;
    if (def.node.type !== 'func_literal' || !closure) return;
    for (const name of this.writtenNames(body, [...closure.keys()], false)) {
      const value = closure.get(name);
      if (clear(value)) continue;
      if (frame.locals.get(name) === value) frame.locals.set(name, undefined);
      closure.set(name, undefined);
    }
  }

  // The names among `names` that code under `node` may write: assigned or incremented (directly or through a field or
  // index), taken by address, or the root of a method call (which may have a pointer receiver). A pointer receiver
  // (`pointer`) is also written by any other bare use: handed on, its pointer can be written elsewhere. Shadowing is
  // ignored, which only adds names.
  private writtenNames(node: Node, names: string[], pointer: boolean) {
    const wanted = new Set(names);
    const written = new Set<string>();
    const stack = [node];
    while (stack.length) {
      const current = stack.pop()!;
      if (current.type === 'identifier' && wanted.has(current.text) && !written.has(current.text)) {
        let path = current;
        while (path.parent && (['selector_expression', 'index_expression'].includes(path.parent.type) &&
          field(path.parent, 'operand')?.equals(path) || path.parent.type === 'parenthesized_expression')) path = path.parent;
        const parent = path.parent;
        const left = parent?.type === 'expression_list' && parent.parent &&
          ['assignment_statement', 'short_var_declaration'].includes(parent.parent.type) &&
          field(parent.parent, 'left')?.equals(parent);
        const write = left || parent?.type === 'inc_dec_statement' ||
          parent?.type === 'unary_expression' && goOperator(parent) === '&' ||
          path !== current && parent?.type === 'call_expression' && field(parent, 'function')?.equals(path) ||
          pointer && path === current && !(parent?.type === 'selector_expression' && field(parent, 'field')?.equals(current));
        if (write) written.add(current.text);
      }
      append(stack, children(current));
    }
    return written;
  }

  // The value of a call that was not followed: an unknown value of its first declared result type, when that is a struct
  // declared in the module (so that its methods still resolve, such as handlers a route names).
  private declaredResult(def: Declaration): Value {
    const result = field(def.node, 'result');
    const type = result?.type === 'parameter_list' ? field(children(result)[0], 'type') : result;
    const object = type ? this.object(this.packages.typeKey(def.file, type)) : undefined;
    if (object) object.pointer = this.packages.isPointer(def.file, type);
    return object;
  }

  private shouldInvoke(def: Declaration, groups: Group[]) {
    if (groups.length || def.node.type === 'func_literal') return true;
    const parameters = children(field(def.node, 'parameters'));
    if (parameters.some(param => ginType.has(this.packages.resolveType(this.packages.typeKey(def.file, field(param, 'type')))))) return true;
    // Gin handlers execute at request time. They are never registration helpers.
    if (parameters.some(param => this.packages.typeKey(def.file, field(param, 'type')) === ginModule + '#Context')) return false;
    const result = field(def.node, 'result');
    // Calls returning handlers are represented by their factory invocation and definition.
    if (this.packages.resolveType(this.packages.typeKey(def.file, result)) === ginModule + '#HandlerFunc') return false;
    if (result?.type === 'function_type') {
      const params = children(field(result, 'parameters'));
      if (params.length === 1 && this.packages.typeKey(def.file, field(params[0], 'type')) === ginModule + '#Context' &&
        !field(result, 'result')) return false;
    }
    return true;
  }

  private invoke(def: Declaration, args: Argument[], receiver: Value, caller: Frame, closure?: Map<string, Value>): Value {
    const groups = args.map(arg => arg.value).filter(isGroup);
    if (caller.calls.length >= maxDepth || caller.calls.includes(def)) {
      if (caller.library && caller.calls.includes(def)) return;
      const reason = caller.calls.includes(def) ? 'recursive Gin registration call' : 'Gin registration call depth exceeded';
      if (groups.length) for (const group of groups) this.issue(caller, args.find(arg => arg.value === group)!.node, reason, group);
      // Only a call that may reach Gin, or that is handed an engine or a function value that may, can miss routes or
      // middleware at the cutoff. A function-typed parameter given an unknown value may be anything.
      else if (this.legacy ? closure || def.node.type === 'func_literal' || this.carries([receiver, ...args.map(arg => arg.value)]) ||
        children(field(def.node, 'parameters')).some(param => field(param, 'type')?.type === 'function_type') ||
        this.reachesGin(def) : this.reachesGin(def) || this.carriesRelevant([receiver, ...args.map(arg => arg.value)]) ||
        closure && this.mayRegister({ kind: 'reference', name: '', def, closure }) ||
        children(field(def.node, 'parameters')).some((param, index) => field(param, 'type')?.type === 'function_type' &&
          args[index]?.value === undefined)) this.issue(this.frame(def.file), def.node, reason);
      return;
    }
    const frame: Frame = { ...caller, file: def.file, locals: new Map(closure), declared: new Set(), calls: [...caller.calls, def],
      invocations: [...caller.invocations, ++this.invocationCount], roots: [receiver, ...args.map(arg => arg.value)],
      captured: [...closure?.keys() ?? []], returns: { other: false } };
    this.visited.add(def);
    const key = nodeKey(def.file, def.node);
    if (this.fromEntry && !this.entered.has(key)) this.entered.set(key, { ...frame, guards: [...frame.guards] });
    const recv = children(field(def.node, 'receiver'))[0];
    if (recv) for (const name of fields(recv, 'name')) {
      const byValue = !this.packages.isPointer(def.file, field(recv, 'type'));
      frame.locals.set(name.text, byValue && typeof receiver === 'object' && receiver.kind === 'object' ?
        this.copyObject(receiver) : receiver);
      frame.declared.add(name.text);
    }
    let index = 0;
    for (const param of children(field(def.node, 'parameters'))) {
      for (const name of fields(param, 'name')) {
        frame.declared.add(name.text);
        if (param.type === 'variadic_parameter_declaration') {
          const rest = args.slice(index);
          const forwarded = rest.length === 1 && rest[0].spread ? rest[0].value : undefined;
          frame.locals.set(name.text, rest.some(arg => arg.spread) ? forwarded : { kind: 'sequence', values: rest.map(arg => arg.value) });
        } else {
          const arg = args[index++];
          const value = arg?.value;
          const type = field(param, 'type');
          const byValue = !this.packages.isPointer(def.file, type) &&
            ['RouterGroup', 'Engine'].some(name => this.packages.resolveType(this.packages.typeKey(def.file, type)) === `${ginModule}#${name}`);
          // A parameter whose value is unknown (an entry followed without its caller, a library provider's result) still
          // has its declared struct type: methods called on it, such as a router struct's Register methods, resolve by
          // that type. Its fields are unknown values of their declared types.
          const opaque = value === undefined || typeof value === 'string' || value.kind === 'reference' || value.kind === 'unset';
          const typed = opaque ? this.object(this.packages.typeKey(def.file, type)) : undefined;
          if (typed) typed.pointer = this.packages.isPointer(def.file, type);
          // A router parameter given no argument at all (a function value a library calls, a function no followed code
          // calls) is a router of unresolved origin: its routes are still indexed, partial.
          const router = !arg && this.packages.resolveType(this.packages.typeKey(def.file, type));
          const anchored = router && ginType.has(router) ? this.anchor(undefined, router === `${ginModule}#Engine`, param, frame) : undefined;
          frame.locals.set(name.text, byValue && isGroup(value) ? copyGroup(value) : typed ?? anchored ?? value);
        }
      }
    }
    const body = field(def.node, 'body');
    const result = body && this.statements(body, frame)?.value;
    // An engine returned on one path does not prove the call never returns nil when another path returns something else.
    if (isGroup(result) && frame.returns!.other) this.maybeNil.add(result);
    for (const key of closure?.keys() ?? []) {
      if (!frame.declared.has(key)) closure!.set(key, frame.locals.get(key));
    }
    return result;
  }

  private statements(node: Node, frame: Frame): Result | undefined {
    if (++this.steps > 100_000) {
      if (!this.exhausted) this.issue(frame, node, 'Gin registration analysis budget exceeded');
      this.exhausted = true;
      return;
    }
    switch (node.type) {
      case 'block': {
        const inner = { ...frame, locals: new Map(frame.locals), declared: new Set<string>() };
        const body = children(node)[0];
        const result = body && this.statements(body, inner);
        frame.conditional ||= inner.conditional;
        frame.guards = inner.guards;
        for (const key of frame.locals.keys()) {
          if (!inner.declared.has(key)) frame.locals.set(key, inner.locals.get(key));
        }
        return result;
      }
      case 'short_var_declaration':
      case 'assignment_statement': {
        if (node.type === 'assignment_statement' && this.handlersWrite(node, frame)) return;
        const values = children(field(node, 'right')).map(value => this.assignmentValue(value, frame));
        // `v, err := s.settings.GetX()`: a value the walk does not know may be a settings default (see Assumed).
        const first = children(field(node, 'left'))[0];
        const value = values[0];
        if (this.anchoring && values.length === 1 && children(field(node, 'right'))[0]?.type === 'call_expression' &&
          first?.type === 'identifier' && first.text !== '_' &&
          (value === undefined || typeof value === 'object' && value.kind === 'reference' && value.call !== undefined)) {
          const assumed = this.gates.assumed(first, frame.file);
          if (assumed && settingsOnly(assumed.notes)) values[0] = { kind: 'assumed', value: assumed.value, notes: assumed.notes, site: site(frame, node) };
        }
        children(field(node, 'left')).forEach((left, index) => {
          const right = children(field(node, 'right'))[index];
          if (left.type !== 'selector_expression' || !right) return;
          const base = this.dereference(this.evaluate(field(left, 'operand')!, frame));
          if (isCommand(base) || isUrfave(base)) this.unfollowedField(field(left, 'field')!.text, right, frame);
        });
        children(field(node, 'left')).forEach((left, index) => this.assign(left, values[index], frame, node.type === 'short_var_declaration'));
        return;
      }
      case 'var_spec':
      case 'const_spec': {
        const values = children(field(node, 'value')).map(value => this.assignmentValue(value, frame));
        const type = this.packages.typeKey(frame.file, field(node, 'type'));
        fields(node, 'name').forEach((name, index) => {
          frame.declared.add(name.text);
          frame.locals.set(name.text, values[index] ?? this.object(type));
        });
        return;
      }
      case 'expression_statement':
        for (const expression of children(node)) this.evaluate(expression, frame);
        return;
      case 'return_statement': {
        const values = children(children(node)[0]).map(value => this.assignmentValue(value, frame));
        const call = frame.invocations.at(-1);
        const first = values[0];
        if (frame.returns && (!isGroup(first) || first.byValue || this.maybeNil.has(first))) frame.returns.other = true;
        // Only a return inside a branch of this invocation is early. Record what its caller could receive.
        if (!frame.guards.some(guard => guard.kind === 'branch' && guard.call === call)) return { value: values[0] };
        const named = values.length ? [] : [...frame.locals.values()];
        const captured = frame.captured.map(name => frame.locals.get(name));
        return { value: values[0], leaks: this.reachable([...values, ...named, ...frame.roots, ...captured, ...this.global.values()]) };
      }
      case 'for_statement': {
        const replaced = this.replaceSeeded(node, frame);
        if (replaced) return replaced.result;
        const unrolled = this.unroll(node, frame);
        if (unrolled) return unrolled.result;
        return this.conditional(node, frame);
      }
      case 'if_statement':
      case 'expression_switch_statement':
      case 'type_switch_statement':
      case 'select_statement':
        return this.conditional(node, frame);
      case 'go_statement':
      case 'defer_statement':
        for (const child of children(node)) {
          this.evaluate(child, { ...frame, conditional: true, guards: [...frame.guards, this.guard('branch', frame)] });
        }
        return;
      case 'call_expression': this.evaluate(node, frame); return;
      default:
        for (const child of children(node)) {
          const result = this.statements(child, frame);
          if (result) return result;
        }
    }
  }

  // `for _, f := range X { ... }` over a package-level slice filled only by init() appends runs its body once per
  // element, in init order, when every element is a declared function or closure and the body cannot exit early.
  private unroll(node: Node, frame: Frame): { result: Result | undefined } | undefined {
    const clause = children(node).find(child => child.type === 'range_clause');
    const right = clause && field(clause, 'right');
    if (!clause || !right) return;
    if (this.anchoring && right.type === 'identifier' && frame.locals.has(right.text)) return this.unrollLocal(node, clause, right, frame);
    let key: string | undefined;
    if (right.type === 'identifier' && !frame.locals.has(right.text)) key = `${frame.file.pkg}#${right.text}`;
    else if (right.type === 'selector_expression' && field(right, 'operand')?.type === 'identifier' &&
      !frame.locals.has(field(right, 'operand')!.text)) {
      const imported = frame.file.imports.get(field(right, 'operand')!.text);
      if (imported) key = `${imported}#${field(right, 'field')?.text}`;
    }
    const binding = key && this.packages.globals.get(key);
    if (!key || !binding || binding.node.type !== 'var_spec') return;
    const value = this.globalValue(key);
    const type = field(binding.node, 'type');
    const tracked = type?.type === 'slice_type' || binding.value?.type === 'call_expression' &&
      field(binding.value, 'function')?.text === 'make' || binding.value?.type === 'composite_literal';
    if (!tracked) return;
    const body = field(node, 'body');
    const left = children(field(clause, 'left'));
    const elements = typeof value === 'object' && value.kind === 'sequence' ? value.values : undefined;
    const resolved = elements?.every(element => typeof element === 'object' && element.kind === 'reference' && element.def &&
      field(element.def.node, 'body'));
    let exiting = false;
    const stack = body ? [body] : [];
    while (stack.length) {
      const current = stack.pop()!;
      if (exits.has(current.type)) exiting = true;
      if (current.type !== 'func_literal') stack.push(...children(current));
    }
    const leftList = field(clause, 'left');
    const declared = !leftList || clause.text.slice(leftList.endIndex - clause.startIndex).trimStart().startsWith(':=');
    if (!elements || !resolved || !this.sliceSafe(key) || exiting || !body || left.length > 2 ||
      !declared) {
      // The slice holds functions that may register routes, but its contents or the loop are not modeled.
      // Elements that can neither take a router nor be a function (strings, structs of plain values) register nothing.
      const element = this.sliceElement(binding);
      const reach = element !== 'inert' && (!elements || !resolved ? this.sliceReaches(key) : elements.some(element =>
        typeof element === 'object' && element.kind === 'reference' && element.def && this.reachesGin(element.def))) ||
        (body && this.reachesGin({ file: frame.file, node: body }));
      if (reach) this.issue(frame, node, `router function slice ${right.text} unresolved`);
      return;
    }
    let result: Result | undefined;
    for (const element of elements) {
      const inner: Frame = { ...frame, locals: new Map(frame.locals), declared: new Set() };
      left.forEach((name, index) => {
        if (name.text === '_') return;
        inner.declared.add(name.text);
        inner.locals.set(name.text, index === 1 ? element : undefined);
      });
      result = this.statements(body, inner);
      frame.conditional ||= inner.conditional;
      frame.guards = inner.guards;
      for (const name of frame.locals.keys()) {
        if (!inner.declared.has(name)) frame.locals.set(name, inner.locals.get(name));
      }
      if (result) break;
    }
    return { result };
  }

  // In the walk from an engine's static callers: `for _, option := range options { option(&config) }` over a local slice
  // of function values (variadic functional options, a literal list of steps) runs its body once per element, in order,
  // when the body cannot exit early. Any other loop over a local is a branch.
  private unrollLocal(node: Node, clause: Node, right: Node, frame: Frame): { result: Result | undefined } | undefined {
    const value = frame.locals.get(right.text);
    const elements = typeof value === 'object' && value.kind === 'sequence' ? value.values : undefined;
    const body = field(node, 'body');
    const left = children(field(clause, 'left'));
    const leftList = field(clause, 'left');
    const declared = !leftList || clause.text.slice(leftList.endIndex - clause.startIndex).trimStart().startsWith(':=');
    if (!elements?.length || !body || left.length > 2 || !declared || !elements.every(element => typeof element === 'object' &&
      element.kind === 'reference' && element.def && element.call === undefined && field(element.def.node, 'body'))) return;
    const stack = [body];
    while (stack.length) {
      const current = stack.pop()!;
      if (exits.has(current.type)) return;
      if (current.type !== 'func_literal') stack.push(...children(current));
    }
    let result: Result | undefined;
    for (const element of elements) {
      const { def } = element as Reference;
      let enclosing = def!.node.parent;
      while (enclosing && enclosing.type !== 'function_declaration' && enclosing.type !== 'method_declaration') enclosing = enclosing.parent;
      const option = `option ${enclosing ? declarationName({ file: def!.file, node: enclosing }) : (element as Reference).name} ` +
        `(${def!.file.path}:${def!.node.startPosition.row + 1})`;
      const inner: Frame = { ...frame, locals: new Map(frame.locals), declared: new Set(), option };
      left.forEach((name, index) => {
        if (name.text === '_') return;
        inner.declared.add(name.text);
        inner.locals.set(name.text, index === 1 ? element : undefined);
      });
      result = this.statements(body, inner);
      frame.conditional ||= inner.conditional;
      frame.guards = inner.guards;
      for (const name of frame.locals.keys()) {
        if (!inner.declared.has(name)) frame.locals.set(name, inner.locals.get(name));
      }
      if (result) break;
    }
    return { result };
  }

  // A condition on values held at settings defaults (see Assumed), such as a field a functional option set from one,
  // combined with literals and constants by `!`, `&&`, `||`, `==` and `!=`: a gate on settings defaults. 'undecided' when
  // it reads such a value but some other piece leaves it undecided; undefined when it reads none.
  private assumedGate(condition: Node, frame: Frame): { value: boolean; taken: boolean; reason: string; notes: string[] } | 'undecided' | undefined {
    let read = false;
    const scalar = (node: Node, notes: string[]): Scalar | undefined => {
      switch (node.type) {
        case 'parenthesized_expression': {
          const inner = children(node)[0];
          return inner && scalar(inner, notes);
        }
        case 'true':
        case 'false': return this.truth(node, frame);
        case 'interpreted_string_literal':
        case 'raw_string_literal': return this.constant(node, frame);
        case 'unary_expression': {
          const operand = field(node, 'operand');
          const value = goOperator(node) === '!' && operand ? scalar(operand, notes) : undefined;
          return typeof value === 'boolean' ? !value : undefined;
        }
        case 'identifier':
        case 'selector_expression': {
          const constant = this.constant(node, frame);
          if (constant !== undefined) return constant;
          const value = this.evaluate(node, frame);
          if (typeof value !== 'object' || value.kind !== 'assumed') return;
          read = true;
          append(notes, value.notes);
          return value.value;
        }
        case 'binary_expression': {
          const operator = field(node, 'operator')?.text;
          const left = field(node, 'left');
          const right = field(node, 'right');
          if (!left || !right) return;
          const leftNotes: string[] = [], rightNotes: string[] = [];
          const a = scalar(left, leftNotes);
          const b = scalar(right, rightNotes);
          if (operator === '&&' || operator === '||') {
            // A side that decides the result alone is enough; its notes are the only ones kept.
            const stop = operator === '||';
            if (a === stop) return append(notes, leftNotes), stop;
            if (b === stop) return append(notes, rightNotes), stop;
            if (typeof a !== 'boolean' || typeof b !== 'boolean') return;
            append(notes, [...leftNotes, ...rightNotes]);
            return !stop;
          }
          if ((operator !== '==' && operator !== '!=') || a === undefined || typeof a !== typeof b) return;
          append(notes, [...leftNotes, ...rightNotes]);
          return operator === '==' ? a === b : a !== b;
        }
      }
    };
    const notes: string[] = [];
    const value = scalar(condition, notes);
    if (typeof value !== 'boolean' || !notes.length) return read ? 'undecided' : undefined;
    return { value, taken: value, reason: 'settings default assumed', notes: [...new Set(notes)] };
  }

  // Only the keywords true and false, and constants with one literal declaration in a file without build constraints,
  // are decided, and only when nothing in the enclosing function or package redeclares the name. Everything else is a branch.
  private truth(node: Node, frame: Frame): boolean | undefined {
    switch (node.type) {
      case 'true':
      case 'false':
        return this.shadowed(node.text, node, frame, frame.file.pkg) ? undefined : node.type === 'true';
      case 'parenthesized_expression': {
        const inner = children(node)[0];
        return inner && this.truth(inner, frame);
      }
      case 'unary_expression': {
        const operand = field(node, 'operand');
        const value = goOperator(node) === '!' && operand ? this.truth(operand, frame) : undefined;
        return value === undefined ? undefined : !value;
      }
      case 'identifier':
      case 'selector_expression': {
        const value = this.constant(node, frame);
        return typeof value === 'boolean' ? value : undefined;
      }
      case 'binary_expression': {
        const operator = field(node, 'operator')?.text;
        const left = field(node, 'left');
        const right = field(node, 'right');
        if (!left || !right) return;
        if (operator === '&&' || operator === '||') {
          const a = this.truth(left, frame);
          const b = this.truth(right, frame);
          if (operator === '&&') return a === false || b === false ? false : a && b ? true : undefined;
          return a === true || b === true ? true : a === false && b === false ? false : undefined;
        }
        if (operator !== '==' && operator !== '!=') return;
        const isNil = this.nilCheck(left, right, node, frame) ?? this.nilCheck(right, left, node, frame);
        if (isNil !== undefined) return operator === '==' ? isNil : !isNil;
        const a = this.constant(left, frame);
        const b = this.constant(right, frame);
        if (typeof a !== 'string' || typeof b !== 'string') return;
        return operator === '==' ? a === b : a !== b;
      }
    }
  }

  // `x == nil` for a local holding an engine (never nil), or holding a library getter's first read when the if
  // statement it guards calls the matching setter: the registry is assumed empty until its setter first runs.
  private nilCheck(operand: Node, other: Node, condition: Node, frame: Frame): boolean | undefined {
    if (other.type !== 'nil' || operand.type !== 'identifier' || !frame.locals.has(operand.text) ||
      this.shadowed('nil', other, { ...frame, locals: new Map() }, frame.file.pkg)) return;
    const value = frame.locals.get(operand.text);
    if (isGroup(value) && !value.byValue) return this.maybeNil.has(value) ? undefined : false;
    if (typeof value !== 'object' || value.kind !== 'unset') return;
    const statement = condition.parent;
    if (statement?.type !== 'if_statement' || !field(statement, 'condition')?.equals(condition)) return;
    // The nil branch is the consequence of `== nil` and the alternative of `!= nil`.
    const negated = field(condition, 'operator')?.text === '!=';
    const branch = field(statement, negated ? 'alternative' : 'consequence');
    const stack = branch ? [branch] : [];
    while (stack.length) {
      const current = stack.pop()!;
      const callee = current.type === 'call_expression' ? field(current, 'function') : undefined;
      if (callee?.type === 'selector_expression' && field(callee, 'field')?.text === `Set${value.suffix}` &&
        text(field(callee, 'operand')!) === value.receiver) {
        value.checked = true;
        return true;
      }
      if (current.type !== 'func_literal') stack.push(...children(current));
    }
  }

  // A string literal, or a package constant whose single declaration is a string or boolean literal.
  // Interpreted strings with escapes are not folded: byte escapes do not map to JavaScript code points.
  private constant(node: Node, frame: Frame): string | boolean | undefined {
    if (node.type === 'interpreted_string_literal' || node.type === 'raw_string_literal') return literal(node);
    if (node.type === 'parenthesized_expression') {
      const inner = children(node)[0];
      return inner && this.constant(inner, frame);
    }
    let pkg = frame.file.pkg;
    let name = node.text;
    if (node.type === 'selector_expression') {
      const operand = field(node, 'operand');
      const imported = operand?.type === 'identifier' ? frame.file.imports.get(operand.text) : undefined;
      if (!operand || !imported || this.shadowed(operand.text, node, frame)) return;
      pkg = imported;
      name = field(node, 'field')?.text ?? '';
    } else if (node.type !== 'identifier' || frame.file.imports.has(name)) return;
    const key = `${pkg}#${name}`;
    if (this.packages.variant.has(key) || this.shadowed(name, node, frame)) return;
    const binding = this.packages.globals.get(key);
    const value = binding?.node.type === 'const_spec' ? binding.value : undefined;
    if (!binding || !value) return;
    if (value.type === 'interpreted_string_literal' || value.type === 'raw_string_literal') return literal(value);
    if ((value.type === 'true' || value.type === 'false') && !this.declaredIn(binding.file.pkg, value.type)) return value.type === 'true';
  }

  // Whether a local, the enclosing function or (for predeclared names) the package redeclares a name.
  private shadowed(name: string, node: Node, frame: Frame, pkg?: string) {
    if (frame.locals.has(name)) return true;
    let outermost: Node | undefined;
    for (let current: Node | null = node; current; current = current.parent) {
      if (['function_declaration', 'method_declaration', 'func_literal'].includes(current.type)) outermost = current;
    }
    return (outermost ? declares(outermost, name) : false) || (pkg !== undefined && this.declaredIn(pkg, name));
  }

  private readonly packageNames = new Map<string, boolean>();
  private declaredIn(pkg: string, name: string) {
    const key = `${pkg}#${name}`;
    let found = this.packageNames.get(key);
    if (found === undefined) {
      found = this.packages.sourcePackages(pkg).some(file => declares(file.tree.rootNode, name));
      this.packageNames.set(key, found);
    }
    return found;
  }

  private conditional(node: Node, frame: Frame): Result | undefined {
    const outer: Frame = { ...frame, locals: new Map(frame.locals), declared: new Set() };
    const initializer = field(node, 'initializer');
    if (initializer) this.statements(initializer, outer);
    const condition = field(node, 'condition') ?? field(node, 'value');
    if (condition) this.evaluate(condition, outer);
    const decided = node.type === 'if_statement' && condition ? this.truth(condition, outer) : undefined;
    const switched = node.type === 'type_switch_statement' && condition ? this.engineCase(node, condition, outer) : undefined;
    if (switched) {
      // A type switch on a tracked engine whose first case is *gin.Engine runs that case and never the others.
      const branch: Frame = { ...outer, locals: new Map(outer.locals), declared: new Set() };
      for (const alias of children(field(node, 'alias'))) {
        branch.declared.add(alias.text);
        branch.locals.set(alias.text, this.evaluate(condition!, outer));
      }
      const result = this.statements(switched, branch);
      for (const key of frame.locals.keys()) {
        if (!outer.declared.has(key) && !branch.declared.has(key)) frame.locals.set(key, branch.locals.get(key));
      }
      frame.conditional ||= branch.conditional;
      frame.guards = branch.guards;
      return result;
    }
    if (decided !== undefined) {
      // A decided condition runs one branch unconditionally and never the other.
      const taken = field(node, decided ? 'consequence' : 'alternative');
      const result = taken && this.statements(taken, outer);
      for (const key of frame.locals.keys()) {
        if (!outer.declared.has(key)) frame.locals.set(key, outer.locals.get(key));
      }
      frame.conditional ||= outer.conditional;
      frame.guards = outer.guards;
      return result;
    }
    const alternatives = new Map<Group, GroupState[]>();
    let mayReturn = false;
    // Which sides of the if statement may return (true: its consequence).
    const returning = new Set<boolean>();
    const leaks = new Set<Origin>();
    // A boolean configuration field this if statement reads, at the app's default configuration file. In the walk from an
    // engine's static callers, also a condition on values held at settings defaults (see assumedGate).
    const configured = node.type === 'if_statement' && condition ? this.gates.evaluate(condition, frame.file) : undefined;
    const assumed = this.anchoring && node.type === 'if_statement' && condition && !configured ? this.assumedGate(condition, outer) : undefined;
    const gate = configured ?? (assumed === 'undecided' ? undefined : assumed);
    const gateIssue: BackendIssue | undefined = gate && { ...site(frame, condition!), reason: gate.reason };
    const consequence = field(node, 'consequence');
    for (const child of children(node)) {
      if (initializer?.equals(child) || condition?.equals(child)) continue;
      const runs = gate && (consequence?.equals(child) ? gate.taken : !gate.taken);
      const branch: Frame = {
        ...outer, locals: new Map(outer.locals), declared: new Set(), conditional: true, mutations: new Map(),
        guards: [...outer.guards, { ...this.guard('branch', outer), gate: gate && { runs: runs!, issue: gateIssue!, notes: gate.notes } }]
      };
      const result = this.statements(child, branch);
      // A nested conditional that may return leaves its return guard on the branch.
      const nested = branch.guards.filter(guard => guard.kind === 'return' && !outer.guards.includes(guard));
      if (result || nested.length) {
        mayReturn = true;
        returning.add(!!consequence?.equals(child));
      }
      for (const origin of [result?.leaks ?? [], ...nested.map(guard => guard.leaks ?? [])].flatMap(set => [...set])) leaks.add(origin);
      for (const [group, previous] of branch.mutations!) {
        const changes = alternatives.get(group) ?? [];
        // Entries a branch wrote into the library prefix sit ahead of the earlier ones (see handlersWrite); the others follow them.
        const old = new Set(previous.layers);
        const front = group.layers.filter(id => this.fronted.has(id) && !old.has(id));
        changes.push({ layers: group.layers.slice(previous.layers.length + front.length), issues: group.issues.slice(previous.issues.length), front });
        alternatives.set(group, changes);
        Object.assign(group, previous);
      }
      for (const [name, value] of frame.locals) {
        if (branch.declared.has(name) || branch.locals.get(name) === value) continue;
        if (isGroup(value)) this.issue(frame, child, 'conditional reassignment of Gin router', value);
        else if (isGroup(branch.locals.get(name))) this.issue(frame, child, 'conditional assignment of Gin router');
        else frame.locals.set(name, undefined);
      }
    }
    frame.conditional ||= mayReturn;
    if (mayReturn && this.anchoring) {
      // An early return on one side of a gate on settings defaults is decided there: the code after it runs at the
      // defaults exactly when that side is not taken (see Guard). Writes past it stay unknown all the same.
      const side = gate?.notes && settingsOnly(gate.notes) && returning.size === 1 ? [...returning][0] : undefined;
      const after: Gate | undefined = side === undefined ? undefined :
        { runs: side ? !gate!.taken : gate!.taken, issue: gateIssue!, notes: gate!.notes };
      const undecided = assumed === 'undecided' ? { ...site(frame, condition!), reason: 'early return undecided at settings defaults' } : undefined;
      frame.guards = [...frame.guards, { ...this.guard('return', frame), leaks, served: this.served, engines: this.servedEngines,
        ...after ? { gate: after } : {}, ...undecided ? { undecided } : {} }];
    } else if (mayReturn) frame.guards = [...frame.guards, { ...this.guard('return', frame), leaks, served: this.served }];
    for (const [group, changes] of alternatives) {
      this.mutable(group, frame);
      for (const change of changes) {
        // Entries a branch may or may not add: positions after them are no longer known (see handlersWrite).
        if (change.layers.length) group.inexact = true;
        if (change.front?.length) {
          group.layers = [...change.front, ...group.layers];
          group.prefix = [...change.front.map(() => -1), ...group.prefix ?? []];
        }
        append(group.layers, change.layers);
        append(group.issues, change.issues);
      }
    }
  }

  private engineCase(node: Node, value: Node, frame: Frame) {
    if (value.type !== 'identifier') return;
    const group = this.evaluate(value, frame);
    if (!isGroup(group) || !group.engine || group.byValue) return;
    const first = children(node).find(child => child.type === 'type_case');
    if (!first || !fields(first, 'type').some(type => this.enginePointer(frame.file, type))) return;
    const stack = [first];
    while (stack.length) {
      const current = stack.pop()!;
      if (exits.has(current.type) && current.type !== 'return_statement') return;
      if (current.type !== 'func_literal') stack.push(...children(current));
    }
    return first;
  }

  private assign(left: Node, value: Value, frame: Frame, declare: boolean) {
    if (left.type === 'identifier') {
      if (left.text === '_') return;
      const key = `${frame.file.pkg}#${left.text}`;
      if (declare && !frame.declared.has(left.text)) frame.declared.add(left.text);
      if (declare || frame.locals.has(left.text) || !this.packages.globals.has(key)) {
        frame.locals.set(left.text, value);
      } else {
        const old = this.globalValue(key);
        if (frame.conditional && isGroup(old)) this.issue(frame, left, 'conditional reassignment of Gin router', old);
        else this.global.set(key, value);
      }
    } else if (left.type === 'selector_expression') {
      const base = this.dereference(this.evaluate(field(left, 'operand')!, frame));
      const name = field(left, 'field')!.text;
      if (typeof base === 'object' && base.kind === 'package') {
        const key = `${base.path}#${name}`;
        if (this.packages.globals.has(key)) {
          const previous = this.globalValue(key);
          if (isGroup(previous) && frame.conditional) this.issue(frame, left, 'conditional assignment of Gin router', previous);
          else this.global.set(key, frame.conditional ? undefined : value);
        }
      }
      if (typeof base === 'object' && base.kind === 'object') {
        const previous = this.member(base, name);
        const created = base.guards;
        const conditional = frame.conditional && (!created || frame.guards.some(guard => !created.has(guard.id)));
        if (conditional && (isGroup(previous) || isGroup(value))) {
          this.issue(frame, left, 'conditional assignment of Gin router field', isGroup(previous) ? previous : undefined);
        } else base.members.set(name, conditional ? undefined : value);
        if (frame.option && typeof value === 'object' && value.kind === 'reference' && value.call !== undefined) this.optionOf.set(value, frame.option);
      }
      // A library's engine is written through its getter's result (`r := lib.GetEngine(); r.Handlers = f(r.Handlers)`).
      const router = name === 'Handlers' ? isGroup(base) ? base : this.seededValue(base, frame, left) : undefined;
      if (router) {
        this.issue(frame, left, 'Gin handler slice mutation unresolved', router);
        router.inexact = true;
      }
    } else if (left.type === 'unary_expression' && goOperator(left) === '*') {
      const address = this.evaluate(field(left, 'operand')!, frame);
      if (typeof address === 'object' && address.kind === 'address') this.assign(address.target, value, address.frame, false);
    } else if (left.type === 'index_expression') {
      const operand = field(left, 'operand');
      if (!operand) return;
      const sequence = this.evaluate(operand, frame);
      if (typeof sequence === 'object' && sequence.kind === 'sequence') {
        sequence.values.fill(undefined);
      } else if (operand.type === 'selector_expression' && field(operand, 'field')?.text === 'Handlers') {
        const value = this.evaluate(field(operand, 'operand')!, frame);
        const receiver = isGroup(value) ? value : this.seededValue(this.dereference(value), frame, left);
        if (receiver) {
          this.issue(frame, left, 'Gin handler slice mutation unresolved', receiver);
          receiver.inexact = true;
        }
      }
    }
  }

  private expanded(args: Argument[], frame: Frame, group: Group) {
    return args.flatMap(arg => {
      if (!arg.spread) return [arg];
      if (typeof arg.value === 'object' && arg.value.kind === 'sequence') {
        return arg.value.values.map(value => ({ node: arg.node, value }));
      }
      this.issue(frame, arg.node, 'handler spread unresolved', group);
      return [{ ...arg, value: undefined }];
    });
  }

  private layer(value: Value, node: Node, frame: Frame, kind: BackendLayer['kind'], scope: BackendLayer['scope'], via: string) {
    if (typeof value !== 'object' || value.kind !== 'reference') return;
    const def: [string, number] | undefined = value.def && [value.def.file.path, value.def.node.startPosition.row + 1];
    return this.raw.push({ layer: { ...site(frame, node), kind, scope, name: value.name, call: value.call, def, via: [via] },
      guards: frame.guards }) - 1;
  }

  private intern(layer: BackendLayer) {
    const key = JSON.stringify(layer);
    const previous = this.layers.get(key);
    if (previous !== undefined) return previous;
    const id = this.index.layers.push(layer) - 1;
    this.layers.set(key, id);
    return id;
  }

  private addLayers(group: Group, args: Argument[], node: Node, frame: Frame, scope: 'app' | 'group' | 'route', via: string) {
    const kind = scope === 'app' ? 'engine-middleware' : scope === 'group' ? 'group-middleware' : 'route-middleware';
    // Entries added under a guard (after an early return, in a go/defer, a short-circuit operand, a library callback) may
    // be missing at run time: positions after them are no longer known (see handlersWrite).
    if (args.length && scope !== 'route' && this.relevant(frame.guards, group).length) group.inexact = true;
    for (const arg of args) {
      const layer = this.layer(arg.value, node, frame, kind, scope, via);
      if (layer !== undefined) group.layers.push(layer);
      else {
        group.inexact = true;
        if (!arg.spread) this.issue(frame, arg.node, 'handler value unresolved', group);
      }
    }
  }

  // The router whose handler list `<router>.Handlers` names: an analyzed router, or one a library hands out (see anchor).
  private handlersOf(node: Node | null | undefined, frame: Frame): Group | undefined {
    if (node?.type !== 'selector_expression' || field(node, 'field')?.text !== 'Handlers') return;
    const operand = field(node, 'operand')!;
    const receiver = this.dereference(this.evaluate(operand, frame));
    if (isGroup(receiver)) return receiver;
    if (typeof receiver === 'object' && receiver.kind === 'reference' && receiver.external && !receiver.def &&
      ([...frame.file.imports.values()].some(path => path.startsWith(ginModule)) || this.seededValue(receiver, frame))) {
      return this.anchor(`${receiver.external}${receiver.call ?? ''}`, true, operand, frame, true);
    }
  }

  // A direct write of a router's handler list (RouterGroup.Handlers), applied in program order with Use(): an index write,
  // append, prepend (`append([]HandlerFunc{f}, r.Handlers...)`), slices.Insert, truncation (`r.Handlers[:n]`) or a whole
  // new list. Positions are exact on a list the analysis built entry by entry. On a list starting with library entries of
  // unknown number, a handler written at a position is shown ahead of every analyzed entry (it replaces or precedes a
  // library entry), and the router stays partial. Any other write (or one in a branch that is not an append) leaves the
  // list unresolved. Returns false when the statement is not such a write (left to assign).
  private handlersWrite(node: Node, frame: Frame): boolean {
    const [left, ...lefts] = children(field(node, 'left'));
    const [right, ...rights] = children(field(node, 'right'));
    if (!left || !right || lefts.length || rights.length || field(node, 'operator')?.text !== '=') return false;
    const target = left.type === 'index_expression' ? field(left, 'operand') : left;
    const group = this.handlersOf(target, frame);
    if (!group) return false;
    const list = text(target!);
    const same = (value?: Node | null) => value?.type === 'selector_expression' && text(value) === list;
    const int = (value?: Node | null) => value?.type === 'int_literal' && /^\d+$/.test(value.text) ? Number(value.text) : undefined;
    const argument = (arg: Node): Argument => {
      const spread = arg.type === 'variadic_argument';
      return { node: arg, spread, value: this.assignmentValue(spread ? children(arg)[0] : arg, frame) };
    };
    const callee = right.type === 'call_expression' ? field(right, 'function') : undefined;
    const args = right.type === 'call_expression' ? children(field(right, 'arguments')) : [];
    const builtin = callee?.text === 'append' && !frame.locals.has('append') && !this.declaredIn(frame.file.pkg, 'append');
    const pkg = callee?.type === 'selector_expression' ? frame.file.imports.get(field(callee, 'operand')!.text) : undefined;
    let at: number | 'end' | undefined;
    let remove = 0;
    let added: Argument[] = [];
    if (left.type === 'index_expression') [at, remove, added] = [int(field(left, 'index')), 1, [argument(right)]];
    else if (builtin && same(args[0])) [at, added] = ['end', args.slice(1).map(argument)];
    else if (builtin && args.length && args.at(-1)!.type === 'variadic_argument' && same(children(args.at(-1)!)[0])) {
      [at, added] = [0, args.slice(0, -1).map((arg, index) => index ? argument(arg) : { ...argument(arg), spread: true })];
    } else if ((pkg === 'slices' || pkg === 'golang.org/x/exp/slices') && field(callee!, 'field')?.text === 'Insert' && same(args[0])) {
      [at, added] = [int(args[1]), args.slice(2).map(argument)];
    } else if (right.type === 'slice_expression' && same(field(right, 'operand')) && !field(right, 'capacity') &&
      (!field(right, 'start') || int(field(right, 'start')) === 0)) {
      [at, remove] = [field(right, 'end') ? int(field(right, 'end')) : 'end', Infinity];
    } else if (right.type === 'nil' || right.type === 'composite_literal') {
      [at, remove, added] = [0, Infinity, right.type === 'nil' ? [] : [{ ...argument(right), spread: true }]];
    } else return false;
    const whole = at === 0 && remove === Infinity;
    // Only an append is applied when the write may not run (a branch, an early return before it, a go/defer, a library
    // callback) or holds only for some builds: it is merged like Use; any other write leaves the list unresolved.
    const constrained = this.constraints(group, added, node, frame);
    const unsure = frame.mutations || constrained || this.relevant(frame.guards, group).length > 0;
    // An index write into a list starting with library entries, at an unknown index (`for i := range r.Handlers`), under a
    // guard or after entries of unknown number: it replaces an entry that exists at write time, so it precedes every later
    // Use() or append and every router created later has it. It most likely replaces a library entry: it is shown ahead of
    // the analyzed entries, which then stay unordered relative to it, and the library entries and the slot stay unknown.
    if (left.type === 'index_expression' && (group.prefix || group.seeded) && (at === undefined || unsure || group.inexact)) {
      this.mutable(group, frame);
      const start = group.layers.length;
      this.addLayers(group, this.expanded(added, frame, group), node, frame, group.engine ? 'app' : 'group', list);
      const layers = group.layers.splice(start);
      group.inexact = true;
      const { file, line } = site(frame, node);
      if (!layers.length) {
        this.issue(frame, node, 'Gin handler slice mutation unresolved', group);
        return true;
      }
      if (group.layers.length) {
        group.unordered = [...new Set([...group.unordered ?? [], ...group.layers, ...layers])];
        this.issue(frame, node, `order of handler written at ${file}:${line} relative to earlier middleware unknown`, group);
      }
      for (const id of layers) this.fronted.add(id);
      group.layers = [...layers, ...group.layers];
      group.prefix = [...layers.map(() => -1), ...group.prefix ?? []];
      this.issue(frame, node, `handler list entry written at ${file}:${line} replaces a library-provided or unknown entry: library entries and slot unknown`, group);
      return true;
    }
    const resolved = at === 'end' || whole || at !== undefined && !group.inexact && !(group.prefix && remove === Infinity);
    if (!resolved || at === undefined || unsure && at !== 'end') {
      this.expanded(added, frame, group);
      this.issue(frame, node, 'Gin handler slice mutation unresolved', group);
      group.inexact = true;
      return true;
    }
    this.mutable(group, frame);
    if (whole) [group.prefix, group.inexact, group.layers] = [undefined, false, []];
    if (constrained) group.inexact = true;
    const start = group.layers.length;
    this.addLayers(group, this.expanded(added, frame, group), node, frame, group.engine ? 'app' : 'group', list);
    const layers = group.layers.splice(start);
    if (at === 'end' || whole) {
      append(group.layers, layers);
      return true;
    }
    if (!group.prefix) {
      if (at > group.layers.length || remove && at === group.layers.length) {
        this.issue(frame, node, 'Gin handler slice index out of range', group);
        return true;
      }
      group.layers = [...group.layers.slice(0, at), ...layers, ...group.layers.slice(at + remove)];
      return true;
    }
    // Written into the library prefix: kept with the other prefix writes, ordered by position, ahead of analyzed entries.
    const replaced = remove ? group.prefix.indexOf(at) : -1;
    const position = replaced >= 0 ? replaced : group.prefix.filter(index => index < at).length;
    const shifted = group.prefix.map(index => !remove && index >= at ? index + layers.length : index);
    group.prefix = [...shifted.slice(0, position), ...layers.map((_, offset) => at + offset), ...shifted.slice(position + (replaced >= 0 ? 1 : 0))];
    group.layers = [...group.layers.slice(0, position), ...layers, ...group.layers.slice(position + (replaced >= 0 ? 1 : 0))];
    const { file, line } = site(frame, node);
    this.issue(frame, node, `handler list written at ${file}:${line}: library prefix unknown`, group);
    return true;
  }

  // `for i, h := range r.Handlers { if test(h) { r.Handlers[i] = X; return } }` on an engine a library built (see
  // seededEngine): the loop replaces in place each entry whose handler's runtime function name passes the test (see
  // nameTest), only the first when the if body then returns or breaks. Decided when every entry of the list is a seeded
  // one with a known name: the replacement then runs whenever the loop does, and is conditional only when several
  // entries match. No match: the body never runs. Any other loop or test is left to the generic walk (an index write at
  // an unknown slot: see handlersWrite). Returns undefined when not decided.
  private replaceSeeded(node: Node, frame: Frame): { result: Result | undefined } | undefined {
    const clause = children(node).find(child => child.type === 'range_clause');
    const list = clause && field(clause, 'right');
    const names = children(field(clause, 'left'));
    if (!list || list.type !== 'selector_expression' || field(list, 'field')?.text !== 'Handlers' || names.length !== 2 ||
      names.some(name => name.type !== 'identifier' || name.text === '_') || frame.mutations ||
      !/^\s*:=/.test(clause!.text.slice(field(clause!, 'left')!.endIndex - clause!.startIndex))) return;
    const operand = field(list, 'operand')!;
    if (!/^[\w.]+$/.test(operand.text)) return;
    // Only a seeded engine is looked up here: any other list keeps the generic walk, which meets it first where written.
    const receiver = this.dereference(this.evaluate(operand, frame));
    const library = typeof receiver === 'object' && receiver.kind === 'reference' && receiver.external && !receiver.def &&
      this.libraryEngine(`${receiver.external}${receiver.call ?? ''}`);
    const group = isGroup(receiver) ? receiver : library ? this.handlersOf(list, frame) : undefined;
    if (!group?.seeded || group.inexact || group.byValue) return;
    const body = children(children(field(node, 'body'))[0]?.type === 'statement_list' ? children(field(node, 'body'))[0] : field(node, 'body'));
    const test = body.length === 1 && body[0].type === 'if_statement' && !field(body[0], 'alternative') && !field(body[0], 'initializer') ?
      nameTest(this.packages, frame.file, field(body[0], 'condition')!, names[1].text) : undefined;
    if (!test) return;
    const block = field(body[0], 'consequence');
    const statements = children(children(block)[0]?.type === 'statement_list' ? children(block)[0] : block);
    const isWrite = (statement: Node) => {
      const [left, ...more] = statement.type === 'assignment_statement' && field(statement, 'operator')?.text === '=' ?
        children(field(statement, 'left')) : [];
      return !more.length && left?.type === 'index_expression' && field(left, 'operand')?.text === list.text &&
        field(left, 'index')?.text === names[0].text && children(field(statement, 'right')).length === 1;
    };
    const writes = statements.filter(isWrite);
    if (writes.length !== 1) return;
    const exits = statements.slice(statements.indexOf(writes[0]) + 1).some(statement =>
      statement.type === 'return_statement' || statement.type === 'break_statement' && !children(statement).length);
    const entries = group.layers.map(id => group.seeded!.get(id));
    if (entries.some(entry => !entry?.runtime)) return;
    const matches = entries.flatMap((entry, index) => test(entry!.runtime!) ? [index] : []);
    if (!matches.length) return { result: undefined };
    const targets = exits ? matches.slice(0, 1) : matches;
    const inner: Frame = { ...frame, locals: new Map(frame.locals), declared: new Set(names.map(name => name.text)) };
    for (const name of names) inner.locals.set(name.text, undefined);
    let result: Result | undefined;
    for (const statement of statements) {
      if (statement.equals(writes[0])) {
        const value = this.assignmentValue(children(field(statement, 'right'))[0], inner);
        const guards = matches.length === 1 ? inner.guards : [...inner.guards, this.guard('branch', inner)];
        const layers = group.layers.slice();
        for (const index of targets) {
          const layer = this.layer(value, statement, { ...inner, guards }, 'engine-middleware', 'app', list.text);
          if (layer !== undefined) this.raw[layer].layer.via!.push(`replaces ${entries[index]!.label}`);
          else this.issue(frame, statement, 'handler value unresolved', group);
          layers[index] = layer ?? -1;
        }
        if (matches.length > 1 || layers.includes(-1)) group.inexact = true;
        group.layers = layers.filter(id => id >= 0);
        continue;
      }
      if (statement.type === 'break_statement') break;
      result = this.statements(statement, inner);
      if (result) break;
    }
    frame.conditional ||= inner.conditional;
    frame.guards = inner.guards;
    for (const name of frame.locals.keys()) if (!inner.declared.has(name)) frame.locals.set(name, inner.locals.get(name));
    return { result };
  }

  // A registration made in, or naming a function declared in, a file with build constraints holds only for some builds.
  // The constraint is not evaluated: the affected router stays partial and names it.
  // Returns whether any constraint applies.
  private constraints(target: Group, args: Argument[], node: Node, frame: Frame) {
    const files = [frame.file, ...args.map(arg => typeof arg.value === 'object' && arg.value.kind === 'reference' ? arg.value.def?.file : undefined)];
    let found = false;
    for (const file of new Set(files)) {
      const constraint = file && constrained(file) ? constraintOf(file) : undefined;
      if (constraint) this.issue(frame, node, `Gin registration from build-constrained file ${file!.path} (${constraint})`, target);
      found ||= !!constraint;
    }
    return found;
  }

  private groupCall(group: Group, method: string, args: Argument[], node: Node, frame: Frame): Value {
    const callee = text(field(node, 'function')!);
    if (method === 'Use') {
      this.mutable(group, frame);
      // Entries only some builds add: positions after them are no longer known (see handlersWrite).
      if (this.constraints(group, args, node, frame)) group.inexact = true;
      this.addLayers(group, this.expanded(args, frame, group), node, frame, group.engine ? 'app' : 'group', callee);
      return group;
    }
    if (inert.has(method)) return method.startsWith('Static') ? group : undefined;
    if (method !== 'Group' && method !== 'Any' && method !== 'Handle' && method !== 'Match' && !shortcuts.has(method)) {
      this.issue(frame, node, `unrecognized Gin call ${callee}`, group);
      return;
    }
    const current: Group = { ...group, layers: [...group.layers], issues: [...group.issues] };
    const pathIndex = method === 'Handle' || method === 'Match' ? 1 : 0;
    let relative = args[pathIndex]?.value;
    // A path read from a settings default (see Assumed) is that default. Settings can change it: the routes under it stay
    // partial and name it.
    if (typeof relative === 'object' && relative.kind === 'assumed') {
      const { value, notes, site: read } = relative;
      relative = typeof value === 'string' ? value : undefined;
      if (typeof value === 'string') {
        const issue: BackendIssue = { ...read, reason: 'settings default assumed' };
        this.routerIssues.push(issue);
        current.issues.push(issue);
        current.assumed = [...current.assumed ?? [], ...notes];
      }
    }
    // Inside a hook of a CLI with flags, any variable may have been written by flag parsing (a Destination pointer, a
    // flag.StringVar) before the hook ran: only string literals and constants keep their value; other pieces are unknown.
    if (frame.flagged && args[pathIndex]) {
      const fixed = this.flaggedPath(args[pathIndex].node, frame);
      if (fixed.includes('<?>')) relative = fixed;
    }
    // A path read from configuration: "" at a default shown to be empty, else an optional unknown prefix. Either way
    // the configuration can change it, so the route stays partial and names the value.
    const configured = args[pathIndex] && (typeof relative !== 'string' || relative.includes('<?>')) ?
      this.configPath(args[pathIndex].node, frame) : undefined;
    // A value a functional option set from a call the analysis does not know names that option.
    const option = typeof relative === 'object' ? this.optionOf.get(relative) : undefined;
    const by = option ? ` set by ${option}` : '';
    if (configured?.fields.length) relative = configured.path;
    // An unknown piece inside a segment makes the whole segment unknown, never a literal no request matches.
    const known = typeof relative === 'string' ? relative.split('/').map(segment => segment.includes('<?>') ? '<?>' : segment).join('/') : '<?>';
    current.path = joinGin(group.path, known);
    this.constraints(current, args, node, frame);
    const what = method === 'Group' ? 'prefix' : 'route path';
    for (const config of configured?.fields ?? []) {
      this.issue(frame, node, config.empty ? `config prefix ${config.display} matched at its default "" (flags or environment can set it)` :
        `${what} unresolved: ${config.global ? 'config field ' : ''}${config.display}${by}; matched as an optional prefix`, current);
    }
    if (configured?.fields.length) {
      // Named above.
    } else if (typeof relative !== 'string' || relative.includes('<?>')) {
      this.issue(frame, node, `${what} unresolved${by}`, current);
      // Shown when no route matches: the request may be one of this unresolved path.
      if (args[pathIndex]) this.hint(frame, node, `${what} ${text(args[pathIndex].node)} unresolved`);
    }
    if (method === 'Group') {
      const binding = site(frame, node);
      current.engine = false;
      current.layers = current.layers.map(id => {
        const { layer, guards } = this.raw[id];
        if (layer.kind !== 'group-middleware') return id;
        return this.raw.push({ guards, layer: { ...layer, via: [...layer.via ?? [], `copied into ${current.path} at ${binding.file}:${binding.line}`] } }) - 1;
      });
      this.addLayers(current, this.expanded(args.slice(1), frame, current), node, frame, 'group', callee);
      return current;
    }
    const first = args[0]?.value;
    const methods = method === 'Any' ? anyMethods : method === 'Handle' ? [first] : method === 'Match' ?
      typeof first === 'object' && first.kind === 'sequence' ? first.values : [undefined] : [method];
    const handlers = this.expanded(args.slice(pathIndex + 1), frame, current);
    const handler = handlers.pop();
    this.addLayers(current, handlers, node, frame, 'route', callee);
    const binding = site(frame, node);
    // A layer is conditional for this route only when a guard can skip it while the route is still registered.
    // A configuration gate on the layer alone is decided at the default configuration: a layer it skips there is left
    // out, one it runs is kept unflagged, and either way the gate stays a partial (flags and environment variables can
    // change it). Gates on the route itself are ordinary conditional registration, except gates on settings defaults.
    const guards = this.relevant(frame.guards, current);
    const routeGuards = new Set(guards.map(guard => guard.id));
    const settled = guards.filter(guard => guard.gate?.notes);
    const open = guards.length > settled.length;
    const conditions: BackendIssue[] = open ? [{ ...binding, reason: 'conditional registration' }] : [];
    append(conditions, settled.map(guard => guard.gate!.issue));
    append(conditions, guards.flatMap(guard => guard.undecided ? [guard.undecided] : []));
    const assumed = [...settled.flatMap(guard => guard.gate!.notes!), ...current.assumed ?? []];
    const absent = settled.find(guard => !guard.gate!.runs)?.gate;
    const chain = current.layers.flatMap(id => {
      const { layer, guards } = this.raw[id];
      const own = this.relevant(guards, current).filter(guard => !routeGuards.has(guard.id));
      append(assumed, own.flatMap(guard => guard.gate?.notes ?? []));
      const off = own.find(guard => guard.gate && !guard.gate.runs);
      if (off) {
        conditions.push(off.gate!.issue);
        return [];
      }
      append(conditions, own.flatMap(guard => guard.gate ? [guard.gate.issue] : []));
      const unordered = current.unordered?.includes(id);
      if (!own.some(guard => !guard.gate)) return [this.intern(unordered ? { ...layer, flags: ['unordered'] } : layer)];
      conditions.push({ file: layer.file, line: layer.line, reason: 'conditional registration' });
      return [this.intern({ ...layer, flags: unordered ? ['cond', 'unordered'] : ['cond'] })];
    });
    const value = handler?.value;
    const def = typeof value === 'object' && value.kind === 'reference' ? value.def : undefined;
    const name = callName(value);
    if (!name) this.issue(frame, handler?.node ?? node, 'route handler unresolved', current);
    for (const candidate of methods) {
      if (typeof candidate !== 'string' || !/^[A-Z]+$/.test(candidate)) this.issue(frame, node, 'HTTP method unresolved', current);
      const id = this.index.endpoints.length;
      const path = current.path;
      const endpoint: BackendEndpoint = {
        id, method: typeof candidate === 'string' && /^[A-Z]+$/.test(candidate) ? candidate : '*',
        path, rawPath: path, site: binding, chain,
        handler: { name: name ? name + (typeof value === 'object' && value.kind === 'reference' ? value.call ?? '' : '') : '<?>',
          file: def?.file.path ?? binding.file, line: def ? def.node.startPosition.row + 1 : binding.line },
        notes: frame.via.length || assumed.length || current.engineNote ? [...current.engineNote ? [current.engineNote] : [],
          ...frame.via.length ? [viaNote(frame.via)] : [], ...new Set(assumed)] : undefined,
        flags: open ? ['cond'] : undefined,
        // Not registered at the default settings: it never answers, but a request it matches names the assumption.
        shadow: absent && { ...absent.issue, absent: true, reason: `${endpointLabel(candidate, path)} not registered at default ` +
          `${absent.notes!.map(note => /^# assumes default (\S+)/.exec(note)![1]).join(', ')}: settings default assumed` },
        ...group.path !== '/' && path.includes('/*') ? { group: group.path } : {},
        app: current.server
      };
      this.index.endpoints.push(endpoint);
      group.routes.push(endpoint);
      for (const issue of current.issues) this.reported.add(issue);
      for (const issue of [...current.issues, ...conditions]) this.index.issues.push({ ...issue, endpoints: [id] });
    }
    return group;
  }

  // A path made of string constants and configuration values joined by +. Undefined when any piece is something else
  // (a call, an index expression), or when no piece is a configuration value.
  private configPath(node: Node, frame: Frame): { path: string; fields: ConfigField[] } | undefined {
    if (node.type === 'parenthesized_expression') {
      const inner = children(node)[0];
      return inner && this.configPath(inner, frame);
    }
    if (node.type === 'binary_expression' && field(node, 'operator')?.text === '+') {
      const left = this.configPath(field(node, 'left')!, frame) ?? this.constantPath(field(node, 'left')!, frame);
      const right = this.configPath(field(node, 'right')!, frame) ?? this.constantPath(field(node, 'right')!, frame);
      if (!left || !right || !left.fields.length && !right.fields.length) return;
      return { path: left.path + right.path, fields: [...left.fields, ...right.fields] };
    }
    if (node.type !== 'identifier' && node.type !== 'selector_expression') return;
    if (typeof this.evaluate(node, frame) === 'string') return;
    const config = this.prefixes.resolve(node, frame.file);
    return config && { path: config.empty ? '' : '<?>', fields: [config] };
  }

  // A path expression with every piece that is not a string literal or constant replaced by an unknown segment.
  private flaggedPath(node: Node, frame: Frame): string {
    if (node.type === 'parenthesized_expression') {
      const inner = children(node)[0];
      return inner ? this.flaggedPath(inner, frame) : '<?>';
    }
    if (node.type === 'binary_expression' && field(node, 'operator')?.text === '+') {
      return this.flaggedPath(field(node, 'left')!, frame) + this.flaggedPath(field(node, 'right')!, frame);
    }
    const value = this.constant(node, frame);
    return typeof value === 'string' && !value.includes('<?>') ? value : '<?>';
  }

  private constantPath(node: Node, frame: Frame): { path: string; fields: ConfigField[] } | undefined {
    const value = node.type === 'identifier' || node.type === 'selector_expression' || /string_literal$/.test(node.type) ?
      this.evaluate(node, frame) : undefined;
    return typeof value === 'string' && !value.includes('<?>') ? { path: value, fields: [] } : undefined;
  }

  // Methods declared in the analyzed source with the given name.
  private methods(name: string): Declaration[] {
    if (!this.methodsByName) {
      this.methodsByName = new Map();
      for (const [key, declaration] of this.packages.functions) {
        const member = key.slice(key.indexOf('#') + 1);
        if (!member.includes('.')) continue;
        const method = member.slice(member.lastIndexOf('.') + 1);
        this.methodsByName.set(method, [...this.methodsByName.get(method) ?? [], declaration]);
      }
    }
    return this.methodsByName.get(name) ?? [];
  }

  // Whether a call can reach Gin registration: it, or anything it may call or read, creates an engine or uses a router
  // (see GinReach).
  private reachesGin(start: Declaration): boolean {
    return this.legacy ? this.reachesByName(start) : this.reach.reaches(start);
  }

  // The legacy reach (see the constructor): it, or anything it may call or read by name, names a router type, creates an
  // engine, or takes a type that holds one. Unknown or very large reach counts as reachable.
  private readonly nameReach = new Map<string, boolean>();
  private reachesByName(start: Declaration): boolean {
    const key = (declaration: Declaration) => `${declaration.file.path}:${declaration.node.startIndex}`;
    const known = this.nameReach.get(key(start));
    if (known !== undefined) return known;
    const seen = new Map<string, Declaration>([[key(start), start]]);
    const queue = [start];
    const visit = (declaration: Declaration | undefined) => {
      if (declaration && !seen.has(key(declaration))) {
        seen.set(key(declaration), declaration);
        queue.push(declaration);
      }
    };
    const types = new Set<string>();
    const typeReaches = (start: string): boolean => {
      const stack = [start];
      while (stack.length) {
        const type = this.packages.resolveType(stack.pop()!);
        if (ginType.has(type)) return true;
        if (types.has(type)) continue;
        types.add(type);
        for (const ref of this.packages.typeRefs.get(type) ?? []) stack.push(ref);
      }
      return false;
    };
    let reaches = false;
    for (let index = 0; index < queue.length && !reaches; index++) {
      if (index >= 2000) {
        reaches = true;
        break;
      }
      const { file, node } = queue[index];
      const ginImport = (name: string) => file.imports.get(name)?.startsWith(ginModule) ?? false;
      if (ginImport('.')) reaches = true;
      const stack = [node];
      while (stack.length && !reaches) {
        const current = stack.pop()!;
        for (const child of children(current)) stack.push(child);
        if (current.type === 'type_identifier' || current.type === 'qualified_type') {
          const name = current.type === 'qualified_type' ? field(current, 'name')?.text : current.text;
          const pkg = current.type === 'qualified_type' ? field(current, 'package')?.text : undefined;
          reaches = pkg && ginImport(pkg) ? ginRouterMembers.has(name ?? '') : typeReaches(this.packages.typeKey(file, current));
        } else if (current.type === 'selector_expression') {
          const operand = field(current, 'operand');
          const name = field(current, 'field')?.text ?? '';
          const imported = operand?.type === 'identifier' ? file.imports.get(operand.text) : undefined;
          if (imported?.startsWith(ginModule)) reaches = ginRouterMembers.has(name);
          else if (imported) {
            visit(this.packages.functions.get(`${imported}#${name}`));
            visit(this.packages.globals.get(`${imported}#${name}`));
          } else {
            // A router a library hands out (see anchor).
            if (registration.test(name) && ([...file.imports.values()].some(path => path.startsWith(ginModule)) ||
              operand && this.libraryGetter(file, operand))) reaches = true;
            for (const method of this.methods(name)) visit(method);
          }
        } else if (current.type === 'identifier') {
          visit(this.packages.functions.get(`${file.pkg}#${current.text}`));
          visit(this.packages.globals.get(`${file.pkg}#${current.text}`));
          const dot = file.imports.get('.');
          if (dot) visit(this.packages.functions.get(`${dot}#${current.text}`) ?? this.packages.globals.get(`${dot}#${current.text}`));
        }
      }
    }
    if (reaches) this.nameReach.set(key(start), true);
    else for (const id of seen.keys()) this.nameReach.set(id, false);
    return reaches;
  }

  // Legacy (see the constructor): values that may carry an engine or a function value into a call.
  private carries(values: Value[]) {
    const seen = new Set<object>();
    const stack = [...values];
    while (stack.length) {
      const value = stack.pop();
      if (typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      if (isGroup(value) || value.kind === 'address' || value.kind === 'reference' && value.call === undefined) return true;
      if (value.kind === 'object') for (const member of value.members.values()) stack.push(member);
      else if (value.kind === 'sequence') for (const item of value.values) stack.push(item);
    }
    return false;
  }

  private checkPaths(routes: BackendEndpoint[]) {
    const methods = new Map<string, Map<string, BackendEndpoint>>();
    for (const endpoint of routes) {
      if (endpoint.path.includes('<?>') || endpoint.method === '*') continue;
      const segments = endpoint.path.split('/');
      if (segments.some((segment, index) => {
        const tokens = [...segment.matchAll(/[:*]/g)];
        return tokens.length > 1 || tokens.length === 1 &&
          (tokens[0].index === segment.length - 1 ||
            tokens[0][0] === '*' && (tokens[0].index !== 0 || index !== segments.length - 1));
      })) {
        this.index.issues.push({ ...endpoint.site, reason: 'path match uncertain', endpoints: [endpoint.id] });
        continue;
      }
      const shape = endpoint.path.replace(/:[^/]+/g, ':').replace(/\*[^/]+$/, '*');
      const method = methods.get(endpoint.method) ?? new Map<string, BackendEndpoint>();
      const previous = method.get(shape);
      if (previous) this.pathConflict(previous, endpoint);
      else method.set(shape, endpoint);
      methods.set(endpoint.method, method);
    }
    for (const method of methods.values()) {
      for (const [shape, endpoint] of method) {
        for (let slash = shape.indexOf('/'); slash !== -1; slash = shape.indexOf('/', slash + 1)) {
          const wildcard = method.get(shape.slice(0, slash + 1) + '*');
          if (wildcard && wildcard !== endpoint) this.pathConflict(wildcard, endpoint);
        }
      }
    }
  }

  private pathConflict(a: BackendEndpoint, b: BackendEndpoint) {
    this.index.issues.push({ ...b.site, reason: 'path match uncertain: overlapping Gin registrations', endpoints: [a.id, b.id] });
  }
}

const declaring = new Set(['short_var_declaration', 'var_spec', 'const_spec', 'parameter_declaration', 'variadic_parameter_declaration',
  'range_clause', 'receive_statement', 'type_spec', 'type_alias', 'function_declaration', 'method_declaration', 'import_spec']);

// Whether any declaration inside a subtree binds a name: variables, constants, parameters, types, functions or imports.
function declares(root: Node, name: string) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (declaring.has(node.type) && [...fields(node, 'name'), ...children(field(node, 'left'))].some(bound => bound.text === name)) {
      return true;
    }
    stack.push(...children(node));
  }
  return false;
}

const nodeKey = (file: GoFile, node: Node) => `${file.path}:${node.startIndex}`;
const functionTypes = new Set(['function_declaration', 'method_declaration', 'func_literal']);

// The names a function binds: its receiver, parameters and results, and every local it declares, nested scopes included.
function declaredNames(fn: Node): Set<string> {
  const names = new Set<string>();
  const stack = [fn];
  while (stack.length) {
    const node = stack.pop()!;
    stack.push(...children(node));
    if (declaring.has(node.type) && node.type !== 'function_declaration' && node.type !== 'method_declaration' &&
      node.type !== 'import_spec' && node.type !== 'type_spec' && node.type !== 'type_alias') {
      for (const bound of [...fields(node, 'name'), ...children(field(node, 'left'))]) if (bound.type === 'identifier') names.add(bound.text);
    }
  }
  return names;
}

// Whether code between a function and a node inside it may skip the node: a branch of an if or switch statement, a loop,
// a select, a go or defer statement, or the right operand of && or ||.
function branched(node: Node, fn: Node) {
  for (let child = node, current = node.parent; current && !current.equals(fn); child = current, current = current.parent) {
    if (current.type === 'if_statement' && !field(current, 'condition')?.equals(child) && !field(current, 'initializer')?.equals(child)) return true;
    if (['expression_case', 'default_case', 'type_case', 'communication_case', 'for_statement', 'select_statement', 'go_statement',
      'defer_statement'].includes(current.type)) return true;
    if (current.type === 'binary_expression' && /^(?:&&|\|\|)$/.test(field(current, 'operator')?.text ?? '') &&
      field(current, 'right')?.equals(child)) return true;
  }
  return false;
}

// The innermost function (declared or literal) around a node.
function enclosingFunction(node: Node): Node | undefined {
  for (let current = node.parent; current; current = current.parent) if (functionTypes.has(current.type)) return current;
}
