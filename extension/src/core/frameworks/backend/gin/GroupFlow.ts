import { posix } from 'node:path';
import type { Node } from 'web-tree-sitter';
import type { BackendEndpoint, BackendIndex, BackendIssue, BackendLayer, Site } from '../BackendTypes';
import { ginModule } from '../../BackendProbe';
import { children, field, fields, goString } from '../treesitter/GoSyntax';
import { ConfigGates } from './ConfigGates';
import { ConfigPrefix, type ConfigField } from './ConfigPrefix';
import { GinReach } from './GinReach';
import { constrained, constraintOf, declarationName, type Binding, type Declaration, type GoFile, type GoPackages } from './GoPackages';

// A guard marks code that may not run: a branch body, or the rest of an invocation after a possible early return.
// A return guard records the engines its early return may hand back to callers (returned or stored where tracked).
// A return guard created after any call that may serve an engine never exempts later registrations: the served engine
// already lacks them on that path.
// A gate guard comes from a configuration value read at the app's default configuration (see ConfigGates): `runs` says
// whether the guarded code runs there. It only decides middleware layers; routes under it stay conditional, except
// under a gate on settings defaults (`notes` set): a route it skips is kept only as an absent shadow.
type Guard = { id: number; kind: 'branch' | 'return'; call: number; leaks?: Set<Origin>; served?: boolean; gate?: Gate };
type Gate = { runs: boolean; issue: BackendIssue; notes?: string[] };
// Guards active where an engine was created, and the invocations enclosing it. They cannot separate its routes.
type Origin = { guards: Set<number>; calls: Set<number> };
type RawLayer = { layer: BackendLayer; guards: Guard[] };
type Group = {
  kind: 'group'; path: string; engine: boolean; layers: number[]; issues: BackendIssue[]; routes: BackendEndpoint[];
  origin: Origin; byValue?: boolean;
  // Where its engine was created (gin.New() or gin.Default()): routes of different engines never compete for a request.
  server?: Site;
};
// A cobra.Command literal keeps its hook fields as members, the commands added to it, and whether anything outside the
// analysis could change them (an unresolved AddCommand argument, or the command escaping to an unknown call).
type ObjectValue = {
  kind: 'object'; type: string; members: Map<string, Value>; pointer?: boolean;
  commands?: ObjectValue[]; opaque?: boolean; zeroed?: boolean; constructed?: boolean; flagged?: boolean;
};
// `external` names a package member of a module outside the analyzed source, such as a library registry variable.
type Reference = {
  kind: 'reference'; name: string; def?: Declaration; receiver?: Value; call?: string;
  closure?: Map<string, Value>; closureParams?: Set<string>; external?: string;
};
// The result of a library getter read before its setter ran. Only a nil check that guards the setter may consume it.
type Unset = { kind: 'unset'; cell: string; receiver: string; suffix: string; checked: boolean };
type Cell = { value?: Group; poisoned?: boolean; reads: Unset[] };
type Package = { kind: 'package'; path: string; name: string };
type Sequence = { kind: 'sequence'; values: Value[] };
type Address = { kind: 'address'; target: Node; frame: Frame };
type Nil = { kind: 'nil' };
type Value = string | boolean | number | Group | ObjectValue | Reference | Package | Sequence | Address | Unset | Nil | undefined;
type GroupState = Pick<Group, 'layers' | 'issues'>;
type Frame = {
  file: GoFile; locals: Map<string, Value>; declared: Set<string>; params: Set<string>; calls: Declaration[];
  via: string[]; conditional: boolean; mutations?: Map<Group, GroupState>;
  guards: Guard[]; invocations: number[];
  // Values a caller can still observe when this invocation returns: receiver, arguments and captured variables.
  roots: Value[]; captured: string[];
  // Set when a return of this invocation may hand back something other than an engine (nil, an error path, unknown).
  returns?: { other: boolean; slots: Value[][] };
  // Set inside a followed hook of a CLI that declares flags. Flag parsing may write any variable before the hook runs.
  flagged?: boolean;
  // Set inside a call followed only for its result (it cannot reach Gin): calls it makes that cannot reach Gin either are
  // not followed.
  idle?: boolean;
};
type Result = { value: Value; values?: Value[]; leaks?: Set<Origin>; continued?: boolean };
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
  // Set once any call named like a server start (Run*, Serve*, ListenAndServe*) has been evaluated.
  private served = false;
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
  private readonly maybeNil = new Set<Group | ObjectValue>();
  private readonly writeChecks = new Map<string, boolean>();
  private writeSteps = 0;
  private writeExhausted = false;
  private writeIndex = 0;
  private readonly writeIndices = new Map<string, number>();
  private readonly writeStack: string[] = [];
  private readonly writeActive = new Set<string>();
  private multiValues: Value[] | undefined;
  private callValues?: Map<number, Value>;
  // Router issues that reached at least one endpoint.
  private readonly reported = new Set<BackendIssue>();
  private readonly gates: ConfigGates;
  private readonly prefixes: ConfigPrefix;
  private readonly reach: GinReach;

  // `legacy` runs the forward search from main without the engine-anchored call graph (GinReach): every call is followed
  // and reach is decided by name. It is the fallback when that search cannot decide which CLI command serves Gin, fails or
  // exceeds its budget (see GinAdapter).
  constructor(private readonly packages: GoPackages, private readonly index: BackendIndex, private readonly legacy = false) {
    this.gates = new ConfigGates(packages);
    this.prefixes = new ConfigPrefix(packages);
    this.reach = new GinReach(packages);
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
    for (const [, entry] of entries) {
      initialize(entry.file.pkg);
      this.entryCalls.add(this.invocationCount + 1);
      this.invoke(entry, [], undefined, this.frame(entry.file));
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
        if (handler && entries.length && ids.length) this.index.issues.push({ file: def.file.path, line: def.node.startPosition.row + 1,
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

  private frame(file: GoFile): Frame {
    return { file, locals: new Map(), declared: new Set(), params: new Set(), calls: [], via: [], conditional: false, guards: [],
      invocations: [], roots: [], captured: [] };
  }

  private guard(kind: Guard['kind'], frame: Frame): Guard {
    return { id: ++this.guardCount, kind, call: frame.invocations.at(-1) ?? 0 };
  }

  // An early return in main ends the program. One in the engine's creating call chain separates nothing only when the
  // engine stays unreachable to the caller on that path: otherwise the caller may serve it without the skipped layers.
  private relevant(guards: Guard[], group: Group) {
    return guards.filter(guard => !group.origin.guards.has(guard.id) && !(guard.kind === 'return' && !guard.served &&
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
      layers: [...group.layers], issues: [...group.issues]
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

  private scalarZero(type: string): string | boolean | number | undefined {
    if (this.packages.typeNodes.has(type)) return;
    const name = type.slice(type.indexOf('#') + 1);
    if (name === 'bool') return false;
    if (name === 'string') return '';
    if (/^(?:int(?:8|16|32|64)?|uint(?:8|16|32|64)?|uintptr|byte|rune|float(?:32|64))$/.test(name)) return 0;
  }

  private clearObject(object: ObjectValue) {
    object.members.clear();
    object.zeroed = false;
    object.opaque = true;
  }

  private compare(operator: string, left: Value, right: Value): boolean | undefined {
    if (operator === '==' || operator === '!=') {
      if (typeof left === 'object' && left.kind === 'nil' && typeof right === 'object' && right.kind === 'nil') return operator === '==';
      if ((typeof left === 'string' || typeof left === 'boolean' || typeof left === 'number') && typeof left === typeof right) {
        return operator === '==' ? left === right : left !== right;
      }
      return;
    }
    if (typeof left !== 'number' || typeof right !== 'number') return;
    return operator === '<' ? left < right : operator === '<=' ? left <= right : operator === '>' ? left > right :
      operator === '>=' ? left >= right : undefined;
  }

  private member(object: ObjectValue, name: string, seen = new Set<string>()): Value {
    if (seen.has(object.type)) return;
    const definition = this.packages.types.get(object.type);
    const method = this.packages.functions.get(`${object.type}.${name}`);
    if (method) return { kind: 'reference', name: declarationName(method), def: method, receiver: object };
    if (object.members.has(name)) return object.members.get(name);
    const declared = definition?.fields.get(name);
    if (declared) {
      if (object.zeroed && !object.opaque && object.constructed && !declared.pointer) {
        const scalar = this.scalarZero(this.packages.resolveType(declared.type));
        if (scalar !== undefined) return scalar;
      }
      const child = this.object(declared.type);
      if (child) {
        if (declared.pointer) {
          child.pointer = true;
          child.opaque = true;
        } else {
          child.zeroed = object.zeroed && !object.opaque;
          child.constructed = object.constructed;
          child.opaque = object.opaque;
          child.flagged = object.flagged;
        }
      }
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
      case 'true':
      case 'false': return this.shadowed(node.text, node, frame, frame.file.pkg) ? undefined : node.type === 'true';
      case 'nil': return this.shadowed('nil', node, frame, frame.file.pkg) ? undefined : { kind: 'nil' };
      case 'int_literal': return /^\d+$/.test(node.text) ? Number(node.text) : undefined;
      case 'parenthesized_expression':
      case 'literal_element': {
        const inner = children(node)[0];
        return inner && this.evaluate(inner, frame);
      }
      case 'index_expression': {
        const operand = this.dereference(this.evaluate(field(node, 'operand')!, frame));
        const index = this.evaluate(field(node, 'index')!, frame);
        if (typeof operand === 'object' && operand.kind === 'sequence' && typeof index === 'number' &&
          Number.isInteger(index) && index >= 0 && index < operand.values.length) {
          return operand.values[index];
        }
        return;
      }
      case 'unary_expression': {
        const operand = field(node, 'operand');
        if (!operand) return;
        const operator = goOperator(node);
        if (operator === '!') {
          const value = this.evaluate(operand, frame);
          return typeof value === 'boolean' ? !value : undefined;
        }
        if (operator === '&') {
          if (['identifier', 'selector_expression', 'index_expression'].includes(operand.type)) {
            return { kind: 'address', target: operand, frame };
          }
          const value = this.evaluate(operand, frame);
          if (typeof value === 'object' && value.kind === 'object') value.pointer = true;
          return value;
        }
        if (operator === '*') return this.dereference(this.evaluate(operand, frame));
        return;
      }
      case 'binary_expression': {
        const operator = field(node, 'operator')?.text;
        const leftNode = field(node, 'left')!, rightNode = field(node, 'right')!;
        const left = this.evaluate(leftNode, frame);
        if (operator === '&&' || operator === '||') {
          // Go evaluates the right operand only when the left one does not decide the result.
          const decided = this.truth(leftNode, frame);
          if (decided === (operator === '||')) return decided;
          const right = this.evaluate(rightNode, decided === undefined ?
            { ...frame, conditional: true, guards: [...frame.guards, this.guard('branch', frame)] } : frame);
          return decided !== undefined && typeof right === 'boolean' ? right : undefined;
        }
        const right = this.evaluate(rightNode, frame);
        if (operator === '==' || operator === '!=') {
          if (leftNode.type === 'interpreted_string_literal' && leftNode.text.includes('\\') ||
            rightNode.type === 'interpreted_string_literal' && rightNode.text.includes('\\')) return;
          return this.compare(operator, left, right);
        }
        if (typeof left === 'number' && typeof right === 'number') return this.compare(operator ?? '', left, right);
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
        def: { file: frame.file, node }, closure: frame.locals, closureParams: new Set(frame.params)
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
      case 'call_expression': {
        const result = this.call(node, frame);
        this.callValues?.set(node.id, result);
        return result;
      }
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
    object.zeroed = true;
    if (frame.flagged) object.flagged = true;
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
    if (name && /^(?:Run|Serve|ListenAndServe)/.test(name)) this.served = true;
    const receiver = callee.type === 'selector_expression' ?
      this.dereference(this.evaluate(field(callee, 'operand')!, frame)) : undefined;
    const args = children(field(node, 'arguments')).map(arg => {
      const spread = arg.type === 'variadic_argument';
      return { node: arg, spread, value: this.assignmentValue(spread ? children(arg)[0] : arg, frame) };
    });
    this.multiValues = undefined;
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
          const group: Group = { kind: 'group', path: '/', engine: true, layers: [], issues: [], routes: [], server: site(frame, node),
            origin: { guards: new Set(frame.guards.map(guard => guard.id)), calls: new Set(frame.invocations) } };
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
      if (builtin && callee.text === 'len' && args.length === 1) {
        const arg = this.dereference(args[0].value);
        return typeof arg === 'object' && arg.kind === 'sequence' ? arg.values.length : typeof arg === 'string' ? arg.length : undefined;
      }
      if (callee.type === 'identifier' && callee.text === 'new' && args.length === 1) {
        const object = this.object(this.packages.typeKey(frame.file, args[0].node));
        if (object) {
          object.pointer = true;
          object.zeroed = true;
          if (frame.flagged) object.flagged = true;
        }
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
        if (follow || !frame.idle && !unused) {
          return this.invoke(def, args, target.receiver, { ...frame, via, idle: !follow }, target.closure, target.closureParams);
        }
        const safe = this.legacy ? [] : this.objectArgNames(def, target.receiver, args).values;
        this.forget([target.receiver, ...args.map(arg => arg.value)].filter(value => !safe.includes(value)), frame);
        this.forgetWrites(def, target, frame);
        return this.declaredResult(def) ?? { ...target, call: field(node, 'arguments') && text(field(node, 'arguments')!) };
      }
      this.escapeArguments(args, frame, node, callee.text);
      return { ...target, call: field(node, 'arguments') && text(field(node, 'arguments')!) };
    }
    this.escapeArguments(args, frame, node, callee.text);
    if (!receiver && /^(?:Use|Group|Handle|Any|Match|GET|POST|PATCH|PUT|DELETE|HEAD|OPTIONS)$/.test(method)) {
      this.issue(frame, node, `Gin receiver unresolved for ${callee.text}`);
    }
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
    const served = this.served;
    for (const command of selected) {
      this.served = served;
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
      !frame.guards.some(guard => guard.kind === 'branch') && cell.reads.every(read => read.checked)) {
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
    const escape = (value: Value) => {
      if (typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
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
      } else if (value.kind === 'address') {
        const target = this.evaluate(value.target, value.frame);
        escape(target);
        if (typeof target === 'object' && target.kind === 'object' && !isCommand(target) && !isUrfave(target)) this.clearObject(target);
        else this.assign(value.target, undefined, { ...value.frame, conditional: frame.conditional }, false);
      } else if (value.kind === 'object') {
        for (const member of value.members.values()) escape(member);
        if (value.pointer) this.clearObject(value);
      } else if (value.kind === 'sequence') {
        for (const item of value.values) escape(item);
        value.values.fill(undefined);
      }
    };
    for (const arg of args) escape(arg.value);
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
  // registration reads, it is handed something that may register, it writes a tracked struct object, or its result is
  // a CLI command, module struct, option function, string or boolean whose value matters to registration.
  private follows(def: Declaration, target: Reference, args: Argument[]) {
    if (this.reach.invokes(def) || this.carriesRelevant([target.receiver, ...args.map(arg => arg.value)])) return true;
    if (this.writesObjectArgs(def, target.receiver, args)) return true;
    if (def.node.type === 'func_literal') return this.mayRegister(target);
    const result = field(def.node, 'result');
    const types = result?.type === 'parameter_list' ? children(result).map(param => field(param, 'type')) : [result];
    return types.some(type => this.relevantReturnType(def.file, type));
  }

  private relevantReturnType(file: GoFile, type?: Node | null): boolean {
    if (!type) return false;
    if (type.type === 'function_type') return true;
    if (type.type === 'slice_type' || type.type === 'array_type') return this.relevantReturnType(file, field(type, 'element'));
    if (type.type === 'type_identifier' && (type.text === 'string' || type.text === 'bool') && !this.declaredIn(file.pkg, type.text)) {
      return true;
    }
    const resolved = this.packages.resolveType(this.packages.typeKey(file, type));
    if (this.packages.types.has(resolved) || isCliType(resolved)) return true;
    const node = this.packages.typeNodes.get(resolved)?.node;
    return node?.type === 'function_type' || node?.type === 'interface_type' &&
      (this.packages.typeRefs.get(resolved)?.some(ref => this.packages.types.has(this.packages.resolveType(ref))) ?? false);
  }

  private objectArgNames(def: Declaration, receiver: Value, args: Argument[]) {
    const isObj = (v: Value) => typeof v === 'object' && v.kind === 'object' && !isCommand(v) && !isUrfave(v);
    const names: string[] = [];
    const values: Value[] = [];
    const recv = children(field(def.node, 'receiver'))[0];
    if (recv && isObj(receiver) && this.packages.isPointer(def.file, field(recv, 'type'))) {
      for (const n of fields(recv, 'name')) names.push(n.text);
      values.push(receiver);
    }
    let index = 0;
    for (const param of children(field(def.node, 'parameters'))) {
      for (const name of fields(param, 'name')) {
        const val = param.type === 'variadic_parameter_declaration' ? undefined : args[index++]?.value;
        if (isObj(this.dereference(val)) && typeof val === 'object' && (val.kind === 'address' || val.kind === 'object' && val.pointer)) {
          names.push(name.text);
          values.push(val);
        }
      }
    }
    return { names, values };
  }

  private writesObjectArgs(def: Declaration, receiver: Value, args: Argument[]) {
    const { names } = this.objectArgNames(def, receiver, args);
    return names.length > 0 && this.writesTargets(def, names);
  }

  // Whether `def` writes a field of any name in `names`, takes an address of one, aliases one, or passes one to a call that may.
  private writesTargets(def: Declaration, names: string[]): boolean {
    return this.scanWrites(def, names).writes;
  }

  private scanWrites(def: Declaration, names: string[]): { writes: boolean; low: number } {
    const body = field(def.node, 'body');
    if (!body || !names.length) return { writes: false, low: Infinity };
    if (this.writeExhausted) return { writes: true, low: Infinity };
    const sorted = [...new Set(names)].sort();
    const cacheKey = `${def.file.path}:${def.node.startIndex}:${sorted.join(',')}`;
    const cached = this.writeChecks.get(cacheKey);
    if (cached !== undefined) return { writes: cached, low: Infinity };
    if (this.writeActive.has(cacheKey)) return { writes: false, low: this.writeIndices.get(cacheKey)! };
    const myIndex = this.writeIndex++;
    let myLow = myIndex;
    this.writeIndices.set(cacheKey, myIndex);
    this.writeStack.push(cacheKey);
    this.writeActive.add(cacheKey);
    const paramTypes = new Map<string, string>();
    for (const list of [field(def.node, 'receiver'), field(def.node, 'parameters')]) {
      for (const param of children(list)) {
        const typeKey = this.packages.resolveType(this.packages.typeKey(def.file, field(param, 'type')));
        for (const n of fields(param, 'name')) paramTypes.set(n.text, typeKey);
      }
    }
    const wanted = new Set(sorted);
    const stack = [body];
    let writes = false;
    while (stack.length && !writes) {
      if (++this.writeSteps > 100_000) {
        this.writeExhausted = true;
        this.writeStack.length = 0;
        this.writeActive.clear();
        this.unmatched.push({ file: def.file.path, line: def.node.startPosition.row + 1, reason: 'Gin pointer write analysis limit exceeded' });
        return { writes: true, low: Infinity };
      }
      const current = stack.pop()!;
      if (current.type === 'identifier' && wanted.has(current.text)) {
        let path = current;
        while (path.parent && (['selector_expression', 'index_expression'].includes(path.parent.type) &&
          field(path.parent, 'operand')?.equals(path) || path.parent.type === 'parenthesized_expression')) path = path.parent;
        const parent = path.parent;
        const left = parent?.type === 'expression_list' && parent.parent &&
          ['assignment_statement', 'short_var_declaration'].includes(parent.parent.type) && field(parent.parent, 'left')?.equals(parent);
        const fieldKey = parent?.type === 'selector_expression' && field(parent, 'field')?.equals(current) ||
          parent?.type === 'keyed_element' && field(parent, 'key')?.equals(current) ||
          parent?.type === 'literal_element' && parent.parent?.type === 'keyed_element' && field(parent.parent, 'key')?.equals(parent);
        if (left || parent?.type === 'inc_statement' || parent?.type === 'dec_statement' ||
          parent?.type === 'unary_expression' && goOperator(parent) === '&') {
          writes = true;
        } else if (path !== current && parent?.type === 'call_expression' && field(parent, 'function')?.equals(path)) {
          const baseType = path.type === 'selector_expression' && field(path, 'operand')?.equals(current) ?
            paramTypes.get(current.text) : undefined;
          const targetDef = baseType ? this.packages.functions.get(`${baseType}.${field(path, 'field')?.text}`) : undefined;
          const recv = targetDef && children(field(targetDef.node, 'receiver'))[0];
          const res = !targetDef ? { writes: true, low: Infinity } :
            !!recv && this.packages.isPointer(targetDef.file, field(recv, 'type')) ?
              this.scanWrites(targetDef, fields(recv, 'name').map(n => n.text)) : { writes: false, low: Infinity };
          if (res.writes) writes = true;
          else if (res.low < myLow) myLow = res.low;
        } else if (path === current && parent?.type === 'argument_list' && parent.parent?.type === 'call_expression') {
          const idx = children(parent).findIndex(arg => arg.equals(current));
          const callee = field(parent.parent, 'function');
          const imp = callee?.type === 'selector_expression' && field(callee, 'operand')?.type === 'identifier' ?
            def.file.imports.get(field(callee, 'operand')!.text) : undefined;
          const targetDef = callee?.type === 'identifier' ? this.packages.functions.get(`${def.file.pkg}#${callee.text}`) :
            imp ? this.packages.functions.get(`${imp}#${field(callee!, 'field')?.text}`) : undefined;
          const paramName = targetDef && idx >= 0 ?
            children(field(targetDef.node, 'parameters')).flatMap(p => fields(p, 'name'))[idx]?.text : undefined;
          const res = !targetDef || !paramName ? { writes: true, low: Infinity } : this.scanWrites(targetDef, [paramName]);
          if (res.writes) writes = true;
          else if (res.low < myLow) myLow = res.low;
        } else if (path !== current && parent?.type === 'argument_list') {
          const baseType = paramTypes.get(current.text);
          const fieldName = path.type === 'selector_expression' && field(path, 'operand')?.equals(current) ? field(path, 'field')?.text : undefined;
          const fieldInfo = baseType && fieldName ? this.packages.types.get(baseType)?.fields.get(fieldName) : undefined;
          if (!fieldInfo || fieldInfo.pointer || this.scalarZero(this.packages.resolveType(fieldInfo.type)) === undefined) writes = true;
        } else if (path === current && !fieldKey &&
          !(parent?.type === 'binary_expression' && ['==', '!='].includes(field(parent, 'operator')?.text ?? ''))) {
          writes = true;
        }
      }
      append(stack, children(current));
    }
    if (this.writeExhausted) return { writes: true, low: Infinity };
    if (writes || myLow === myIndex) {
      while (this.writeStack.length) {
        const popped = this.writeStack.pop()!;
        this.writeActive.delete(popped);
        this.writeChecks.set(popped, writes);
        if (popped === cacheKey) break;
      }
      return { writes, low: Infinity };
    }
    return { writes: false, low: myLow };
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
      if (value.kind === 'address') {
        const target = this.evaluate(value.target, value.frame);
        if (typeof target === 'object' && target.kind === 'object' && !isCommand(target) && !isUrfave(target)) {
          append(stack, target.members.values());
          this.clearObject(target);
        } else this.assign(value.target, undefined, { ...value.frame, conditional: frame.conditional }, false);
      } else if (value.kind === 'object' && !isCommand(value) && !isUrfave(value)) {
        append(stack, value.members.values());
        if (value.pointer) this.clearObject(value);
      } else if (value.kind === 'sequence') {
        value.values.fill(undefined);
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
      this.clearObject(object);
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
    if (object) {
      object.pointer = this.packages.isPointer(def.file, type);
      object.opaque = true;
    }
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

  private invoke(def: Declaration, args: Argument[], receiver: Value, caller: Frame, closure?: Map<string, Value>,
    closureParams?: Set<string>): Value {
    const groups = args.map(arg => arg.value).filter(isGroup);
    if (caller.calls.length >= maxDepth || caller.calls.includes(def)) {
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
      if (this.writesObjectArgs(def, receiver, args)) {
        this.forget([receiver, ...args.map(arg => arg.value)], caller);
        this.forgetWrites(def, { kind: 'reference', name: '', def, receiver, closure }, caller);
      }
      return;
    }
    const frame: Frame = { ...caller, file: def.file, locals: new Map(closure), declared: new Set(),
      params: new Set(closureParams), calls: [...caller.calls, def],
      invocations: [...caller.invocations, ++this.invocationCount], roots: [receiver, ...args.map(arg => arg.value)],
      captured: [...closure?.keys() ?? []], returns: { other: false, slots: [] } };
    this.visited.add(def);
    const recv = children(field(def.node, 'receiver'))[0];
    if (recv) for (const name of fields(recv, 'name')) {
      const byValue = !this.packages.isPointer(def.file, field(recv, 'type'));
      const bound = byValue && typeof receiver === 'object' && receiver.kind === 'object' ? this.copyObject(receiver) : receiver;
      const obj = this.dereference(bound);
      if (typeof obj === 'object' && obj.kind === 'object' && !isCommand(obj) && !isUrfave(obj)) obj.constructed = true;
      frame.locals.set(name.text, bound);
      frame.declared.add(name.text);
    }
    let index = 0;
    for (const param of children(field(def.node, 'parameters'))) {
      for (const name of fields(param, 'name')) {
        frame.declared.add(name.text);
        frame.params.add(name.text);
        if (param.type === 'variadic_parameter_declaration') {
          const rest = args.slice(index);
          const flat: Value[] = [];
          let known = true;
          for (const arg of rest) {
            if (!arg.spread) flat.push(arg.value);
            else if (typeof arg.value === 'object' && arg.value.kind === 'sequence') append(flat, arg.value.values);
            else known = false;
          }
          frame.locals.set(name.text, known ? { kind: 'sequence', values: flat } : undefined);
        } else {
          const value = args[index++]?.value;
          const type = field(param, 'type');
          const byValue = !this.packages.isPointer(def.file, type) &&
            ['RouterGroup', 'Engine'].some(name => this.packages.resolveType(this.packages.typeKey(def.file, type)) === `${ginModule}#${name}`);
          // A parameter whose value is unknown (an entry followed without its caller, a library provider's result) still
          // has its declared struct type: methods called on it, such as a router struct's Register methods, resolve by
          // that type. Its fields are unknown values of their declared types.
          const opaque = typeof value !== 'object' || value.kind === 'reference' || value.kind === 'unset';
          const typed = opaque ? this.object(this.packages.typeKey(def.file, type)) : undefined;
          if (typed) {
            typed.pointer = this.packages.isPointer(def.file, type);
            typed.opaque = true;
          }
          frame.locals.set(name.text, byValue && isGroup(value) ? copyGroup(value) : typed ?? value);
        }
      }
    }
    const body = field(def.node, 'body');
    const res = body && this.statements(body, frame);
    const values = this.mergeReturns(def, frame.returns!.slots, res?.values ?? [res?.value]);
    const result = values[0];
    for (const v of values) {
      const obj = this.dereference(v);
      if (typeof obj === 'object' && obj.kind === 'object' && !isCommand(obj) && !isUrfave(obj)) obj.constructed = true;
    }
    // An engine returned on one path does not prove the call never returns nil when another path returns something else.
    if (isGroup(result) && frame.returns!.other) this.maybeNil.add(result);
    if (frame.returns!.other) {
      const deref = this.dereference(result);
      if (typeof deref === 'object' && deref.kind === 'object') this.maybeNil.add(deref);
    }
    for (const key of closure?.keys() ?? []) {
      if (!frame.declared.has(key)) closure!.set(key, frame.locals.get(key));
    }
    this.multiValues = values;
    return result;
  }

  private mergeReturns(def: Declaration, slots: Value[][], fallback: Value[]): Value[] {
    if (!slots.length) return fallback;
    if (slots.length === 1) return slots[0];
    const isNil = (v: Value) => typeof v === 'object' && v.kind === 'nil';
    const width = Math.max(...slots.map(s => s.length));
    return Array.from({ length: width }, (_, i) => {
      const all = slots.map(s => s[i]);
      if (all.every(isNil)) return { kind: 'nil' } as Nil;
      const nonNil = all.filter(v => !isNil(v));
      if (nonNil[0] !== undefined && nonNil.every(v => v === nonNil[0])) {
        const v = nonNil[0];
        if (nonNil.length === all.length) return v;
        const deref = this.dereference(v);
        if (isGroup(v) || typeof deref === 'object' && deref.kind === 'object' &&
          typeof v === 'object' && (v.kind === 'address' || v.kind === 'object' && v.pointer)) {
          this.maybeNil.add(isGroup(v) ? v : deref as ObjectValue);
          return v;
        }
      }
      return i === 0 ? this.declaredResult(def) : undefined;
    });
  }

  private assignedValues(list: Node | undefined, count: number, frame: Frame): Value[] {
    const nodes = children(list);
    if (nodes.length === 1 && count > 1 && nodes[0].type === 'call_expression') {
      this.multiValues = undefined;
      const first = this.assignmentValue(nodes[0], frame);
      const multi = this.multiValues as Value[] | undefined;
      this.multiValues = undefined;
      return multi && multi.length > 1 ? multi : [first];
    }
    return nodes.map(value => this.assignmentValue(value, frame));
  }

  private statements(node: Node, frame: Frame): Result | undefined {
    if (++this.steps > 100_000) {
      if (!this.exhausted) this.issue(frame, node, 'Gin registration analysis budget exceeded');
      this.exhausted = true;
      return;
    }
    switch (node.type) {
      case 'block': {
        const inner: Frame = { ...frame, locals: new Map(frame.locals), declared: new Set<string>(), params: new Set(frame.params) };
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
        const lefts = children(field(node, 'left'));
        const values = this.assignedValues(field(node, 'right'), lefts.length, frame);
        lefts.forEach((left, index) => {
          const right = children(field(node, 'right'))[index];
          if (left.type !== 'selector_expression' || !right) return;
          const base = this.dereference(this.evaluate(field(left, 'operand')!, frame));
          if (isCommand(base) || isUrfave(base)) this.unfollowedField(field(left, 'field')!.text, right, frame);
        });
        lefts.forEach((left, index) => this.assign(left, values[index], frame, node.type === 'short_var_declaration'));
        return;
      }
      case 'var_spec':
      case 'const_spec': {
        const names = fields(node, 'name');
        const values = this.assignedValues(field(node, 'value'), names.length, frame);
        const type = this.packages.typeKey(frame.file, field(node, 'type'));
        names.forEach((name, index) => {
          frame.declared.add(name.text);
          frame.params.delete(name.text);
          const fallback = values[index] === undefined ? this.object(type) : undefined;
          if (fallback && node.type === 'var_spec') {
            if (this.packages.isPointer(frame.file, field(node, 'type'))) {
              fallback.pointer = true;
              fallback.opaque = true;
            } else fallback.zeroed = true;
            if (frame.flagged) fallback.flagged = true;
          }
          frame.locals.set(name.text, values[index] ?? fallback);
        });
        return;
      }
      case 'expression_statement':
        for (const expression of children(node)) this.evaluate(expression, frame);
        return;
      case 'continue_statement':
        return { value: undefined, continued: true };
      case 'return_statement': {
        const values = this.assignedValues(children(node)[0], 2, frame);
        const call = frame.invocations.at(-1);
        const first = values[0];
        if (frame.returns && (!isGroup(first) || first.byValue || this.maybeNil.has(first))) frame.returns.other = true;
        frame.returns?.slots.push(values);
        // Only a return inside a branch of this invocation is early. Record what its caller could receive.
        if (!frame.guards.some(guard => guard.kind === 'branch' && guard.call === call)) return { value: values[0], values };
        const named = values.length ? [] : [...frame.locals.values()];
        const captured = frame.captured.map(name => frame.locals.get(name));
        return { value: values[0], values, leaks: this.reachable([...values, ...named, ...frame.roots, ...captured, ...this.global.values()]) };
      }
      case 'for_statement': {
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
    let key: string | undefined;
    if (right.type === 'identifier' && !frame.locals.has(right.text)) key = `${frame.file.pkg}#${right.text}`;
    else if (right.type === 'selector_expression' && field(right, 'operand')?.type === 'identifier' &&
      !frame.locals.has(field(right, 'operand')!.text)) {
      const imported = frame.file.imports.get(field(right, 'operand')!.text);
      if (imported) key = `${imported}#${field(right, 'field')?.text}`;
    }
    const body = field(node, 'body');
    const left = children(field(clause, 'left'));
    const leftList = field(clause, 'left');
    const declared = !leftList || clause.text.slice(leftList.endIndex - clause.startIndex).trimStart().startsWith(':=');
    const binding = key && this.packages.globals.get(key);
    const globalSlice = !!(key && binding && binding.node.type === 'var_spec');
    let elements: Value[] | undefined;
    if (globalSlice) {
      const value = this.globalValue(key!);
      const type = field(binding!.node, 'type');
      const tracked = type?.type === 'slice_type' || binding!.value?.type === 'call_expression' &&
        field(binding!.value, 'function')?.text === 'make' || binding!.value?.type === 'composite_literal';
      if (!tracked) return;
      elements = typeof value === 'object' && value.kind === 'sequence' ? value.values : undefined;
      const resolved = elements?.every(element => typeof element === 'object' && element.kind === 'reference' && element.def &&
        field(element.def.node, 'body'));
      const hasExit = (n: Node): boolean => exits.has(n.type) || n.type !== 'func_literal' && children(n).some(hasExit);
      if (!elements || !resolved || !this.sliceSafe(key!) || !body || hasExit(body) || left.length > 2 || !declared) {
        const element = this.sliceElement(binding!);
        const reach = element !== 'inert' && (!elements || !resolved ? this.sliceReaches(key!) : elements.some(el =>
          typeof el === 'object' && el.kind === 'reference' && el.def && this.reachesGin(el.def))) ||
          (body && this.reachesGin({ file: frame.file, node: body }));
        if (reach) this.issue(frame, node, `router function slice ${right.text} unresolved`);
        return;
      }
    } else {
      const seq = this.dereference(this.evaluate(right, frame));
      const jumps = new Set(['break_statement', 'goto_statement', 'labeled_statement']);
      const hasJump = (n: Node): boolean => jumps.has(n.type) || n.type !== 'func_literal' && children(n).some(hasJump);
      if (typeof seq !== 'object' || seq.kind !== 'sequence' || !body || left.length > 2 ||
        seq.values.some(el => el === undefined) || hasJump(body)) return;
      elements = seq.values;
    }
    let result: Result | undefined;
    for (let i = 0; i < elements.length; i++) {
      const inner: Frame = { ...frame, locals: new Map(frame.locals), declared: new Set(), params: new Set(frame.params) };
      left.forEach((name, index) => {
        if (name.text === '_') return;
        if (declared) inner.declared.add(name.text);
        else inner.params.delete(name.text);
        inner.locals.set(name.text, index === 0 ? (globalSlice ? undefined : i) : elements![i]);
      });
      result = this.statements(body, inner);
      frame.conditional ||= inner.conditional;
      frame.guards = inner.guards;
      for (const name of frame.locals.keys()) if (!inner.declared.has(name)) frame.locals.set(name, inner.locals.get(name));
      if (result?.continued) result = undefined;
      else if (result) break;
    }
    return { result };
  }

  // Only the keywords true and false, unshadowed constants, function/closure parameters, call results and struct fields
  // are decided, and only when nothing in the enclosing function or package redeclares the name. Everything else is a branch.
  private truth(node: Node, frame: Frame, calls?: Map<number, Value>): boolean | undefined {
    switch (node.type) {
      case 'true':
      case 'false':
        return this.shadowed(node.text, node, frame, frame.file.pkg) ? undefined : node.type === 'true';
      case 'parenthesized_expression': {
        const inner = children(node)[0];
        return inner && this.truth(inner, frame, calls);
      }
      case 'unary_expression': {
        const operand = field(node, 'operand');
        const value = goOperator(node) === '!' && operand ? this.truth(operand, frame, calls) : undefined;
        return value === undefined ? undefined : !value;
      }
      case 'identifier':
      case 'selector_expression':
      case 'call_expression': {
        const value = this.truthValue(node, frame, calls);
        return typeof value === 'boolean' ? value : undefined;
      }
      case 'binary_expression': {
        const operator = field(node, 'operator')?.text;
        const left = field(node, 'left');
        const right = field(node, 'right');
        if (!left || !right) return;
        if (operator === '&&' || operator === '||') {
          const a = this.truth(left, frame, calls);
          const b = this.truth(right, frame, calls);
          if (operator === '&&') return a === false || b === false ? false : a && b ? true : undefined;
          return a === true || b === true ? true : a === false && b === false ? false : undefined;
        }
        if (operator === '==' || operator === '!=') {
          const isNil = this.nilCheck(left, right, node, frame) ?? this.nilCheck(right, left, node, frame);
          if (isNil !== undefined) return operator === '==' ? isNil : !isNil;
        }
        return this.compare(operator ?? '', this.truthValue(left, frame, calls), this.truthValue(right, frame, calls));
      }
    }
  }

  private truthValue(node: Node, frame: Frame, calls?: Map<number, Value>): Value {
    if (node.type === 'parenthesized_expression') return children(node)[0] && this.truthValue(children(node)[0]!, frame, calls);
    if (node.type === 'interpreted_string_literal' || node.type === 'raw_string_literal') return literal(node);
    if (node.type === 'call_expression') return calls?.get(node.id);
    const fixed = this.constant(node, frame);
    if (fixed !== undefined) return fixed;
    if (node.type === 'identifier' && !frame.params.has(node.text)) return undefined;
    return this.evaluate(node, frame);
  }

  // `x == nil` for a local holding an engine (never nil), a resolved nil, non-opaque object/function, or a library
  // getter's first read when the if statement it guards calls the matching setter.
  private nilCheck(operand: Node, other: Node, condition: Node, frame: Frame): boolean | undefined {
    if (other.type !== 'nil' || this.shadowed('nil', other, { ...frame, locals: new Map() }, frame.file.pkg)) return;
    if (operand.type === 'nil') return true;
    const value = operand.type === 'identifier' && frame.locals.has(operand.text) ? frame.locals.get(operand.text) :
      operand.type === 'selector_expression' ? this.evaluate(operand, frame) : undefined;
    if (typeof value !== 'object') return;
    if (value.kind === 'nil') return true;
    if (isGroup(value) && !value.byValue) return this.maybeNil.has(value) ? undefined : false;
    if (value.kind === 'object' && value.pointer && !value.opaque) return this.maybeNil.has(value) ? undefined : false;
    if (value.kind === 'address') {
      const target = this.dereference(value);
      return typeof target === 'object' && (isGroup(target) || target.kind === 'object') &&
        (this.maybeNil.has(target) || target.kind === 'object' && target.opaque) ? undefined : false;
    }
    if (value.kind === 'reference' && value.def && value.call === undefined) return false;
    if (value.kind !== 'unset' || operand.type !== 'identifier') return;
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
    const outer: Frame = { ...frame, locals: new Map(frame.locals), declared: new Set(), params: new Set(frame.params) };
    const initializer = field(node, 'initializer');
    if (initializer) this.statements(initializer, outer);
    const condition = field(node, 'condition') ?? field(node, 'value');
    const prevCalls = this.callValues;
    const calls = this.callValues = new Map<number, Value>();
    try {
      if (condition) this.evaluate(condition, outer);
    } finally {
      this.callValues = prevCalls;
    }
    const decided = node.type === 'if_statement' && condition ? this.truth(condition, outer, calls) : undefined;
    const switched = node.type === 'type_switch_statement' && condition ? this.engineCase(node, condition, outer) : undefined;
    if (switched) {
      // A type switch on a tracked engine whose first case is *gin.Engine runs that case and never the others.
      const branch: Frame = { ...outer, locals: new Map(outer.locals), declared: new Set(), params: new Set(outer.params) };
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
    const leaks = new Set<Origin>();
    // A boolean configuration field this if statement reads, at the app's default configuration file.
    const gate = node.type === 'if_statement' && condition ? this.gates.evaluate(condition, frame.file) : undefined;
    const gateIssue: BackendIssue | undefined = gate && { ...site(frame, condition!), reason: gate.reason };
    const consequence = field(node, 'consequence');
    for (const child of children(node)) {
      if (initializer?.equals(child) || condition?.equals(child)) continue;
      const runs = gate && (consequence?.equals(child) ? gate.taken : !gate.taken);
      const branch: Frame = {
        ...outer, locals: new Map(outer.locals), declared: new Set(), params: new Set(outer.params),
        conditional: true, mutations: new Map(),
        guards: [...outer.guards, { ...this.guard('branch', outer), gate: gate && { runs: runs!, issue: gateIssue!, notes: gate.notes } }]
      };
      const result = this.statements(child, branch);
      // A nested conditional that may return leaves its return guard on the branch.
      const nested = branch.guards.filter(guard => guard.kind === 'return' && !outer.guards.includes(guard));
      if (result?.continued) frame.conditional = true;
      else if (result || nested.length) mayReturn = true;
      for (const origin of [result?.leaks ?? [], ...nested.map(guard => guard.leaks ?? [])].flatMap(set => [...set])) leaks.add(origin);
      for (const [group, previous] of branch.mutations!) {
        const changes = alternatives.get(group) ?? [];
        changes.push({ layers: group.layers.slice(previous.layers.length), issues: group.issues.slice(previous.issues.length) });
        alternatives.set(group, changes);
        Object.assign(group, previous);
      }
      for (const [name, value] of frame.locals) {
        if (branch.declared.has(name) || branch.locals.get(name) === value) continue;
        if (isGroup(value)) this.issue(frame, child, 'conditional reassignment of Gin router', value);
        else if (isGroup(branch.locals.get(name))) this.issue(frame, child, 'conditional assignment of Gin router');
        else if (typeof value === 'object' && value.kind === 'object' && !isCommand(value) && !isUrfave(value)) {
          if (this.reachable([value]).size) this.issue(frame, child, 'conditional reassignment of Gin router');
          frame.locals.set(name, { kind: 'object', type: value.type, pointer: value.pointer, members: new Map(), opaque: true });
        } else frame.locals.set(name, undefined);
      }
    }
    frame.conditional ||= mayReturn;
    if (mayReturn) frame.guards = [...frame.guards, { ...this.guard('return', frame), leaks, served: this.served }];
    for (const [group, changes] of alternatives) {
      this.mutable(group, frame);
      for (const change of changes) {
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
      if (declare) {
        if (!frame.declared.has(left.text)) frame.declared.add(left.text);
        frame.params.delete(left.text);
      }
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
        const target = this.embeddedOwner(base, name) ?? base;
        target.constructed = true;
        const previous = this.member(target, name);
        if (frame.conditional && (isGroup(previous) || isGroup(value))) {
          this.issue(frame, left, 'conditional assignment of Gin router field', isGroup(previous) ? previous : undefined);
        } else target.members.set(name, frame.conditional ? undefined : value);
      }
      if (isGroup(base) && name === 'Handlers') this.issue(frame, left, 'Gin handler slice mutation unresolved', base);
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
        const receiver = this.evaluate(field(operand, 'operand')!, frame);
        if (isGroup(receiver)) this.issue(frame, left, 'Gin handler slice mutation unresolved', receiver);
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
    for (const arg of args) {
      const layer = this.layer(arg.value, node, frame, kind, scope, via);
      if (layer !== undefined) group.layers.push(layer);
      else if (!arg.spread) this.issue(frame, arg.node, 'handler value unresolved', group);
    }
  }

  // A registration made in, or naming a function declared in, a file with build constraints holds only for some builds.
  // The constraint is not evaluated: the affected router stays partial and names it.
  private constraints(target: Group, args: Argument[], node: Node, frame: Frame) {
    const files = [frame.file, ...args.map(arg => typeof arg.value === 'object' && arg.value.kind === 'reference' ? arg.value.def?.file : undefined)];
    for (const file of new Set(files)) {
      const constraint = file && constrained(file) ? constraintOf(file) : undefined;
      if (constraint) this.issue(frame, node, `Gin registration from build-constrained file ${file!.path} (${constraint})`, target);
    }
  }

  private groupCall(group: Group, method: string, args: Argument[], node: Node, frame: Frame): Value {
    const callee = text(field(node, 'function')!);
    if (method === 'Use') {
      this.mutable(group, frame);
      this.constraints(group, args, node, frame);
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
    if (configured?.fields.length) relative = configured.path;
    // An unknown piece inside a segment makes the whole segment unknown, never a literal no request matches.
    const known = typeof relative === 'string' ? relative.split('/').map(segment => segment.includes('<?>') ? '<?>' : segment).join('/') : '<?>';
    current.path = joinGin(group.path, known);
    this.constraints(current, args, node, frame);
    const what = method === 'Group' ? 'prefix' : 'route path';
    for (const config of configured?.fields ?? []) {
      this.issue(frame, node, config.empty ? `config prefix ${config.display} matched at its default "" (flags or environment can set it)` :
        `${what} unresolved: ${config.global ? 'config field ' : ''}${config.display}; matched as an optional prefix`, current);
    }
    if (configured?.fields.length) {
      // Named above.
    } else if (typeof relative !== 'string' || relative.includes('<?>')) {
      this.issue(frame, node, `${what} unresolved`, current);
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
    const assumed = settled.flatMap(guard => guard.gate!.notes!);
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
      if (!own.some(guard => !guard.gate)) return [this.intern(layer)];
      conditions.push({ file: layer.file, line: layer.line, reason: 'conditional registration' });
      return [this.intern({ ...layer, flags: ['cond'] })];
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
        notes: frame.via.length || assumed.length ? [...frame.via.length ? [viaNote(frame.via)] : [], ...new Set(assumed)] : undefined,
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
  private embeddedOwner(object: ObjectValue, name: string, seen = new Set<string>()): ObjectValue | undefined {
    if (seen.has(object.type)) return;
    const def = this.packages.types.get(object.type);
    if (!def || def.fields.has(name)) return def?.fields.has(name) ? object : undefined;
    const owners = [...def.fields].filter(([, f]) => f.embedded).map(([key]) => {
      const child = this.member(object, key, seen);
      return typeof child === 'object' && child.kind === 'object' ?
        this.embeddedOwner(child, name, new Set([...seen, object.type])) : undefined;
    }).filter((o): o is ObjectValue => o !== undefined);
    return owners.length === 1 ? owners[0] : undefined;
  }

  private flaggedPath(node: Node, frame: Frame): string {
    if (node.type === 'parenthesized_expression') {
      const inner = children(node)[0];
      return inner ? this.flaggedPath(inner, frame) : '<?>';
    }
    if (node.type === 'binary_expression' && field(node, 'operator')?.text === '+') {
      return this.flaggedPath(field(node, 'left')!, frame) + this.flaggedPath(field(node, 'right')!, frame);
    }
    const value = this.constant(node, frame);
    if (typeof value === 'string' && !value.includes('<?>')) return value;
    if (node.type === 'selector_expression') {
      const base = this.dereference(this.evaluate(field(node, 'operand')!, frame));
      if (typeof base === 'object' && base.kind === 'object' && base.flagged) {
        const fieldVal = this.evaluate(node, frame);
        if (typeof fieldVal === 'string' && !fieldVal.includes('<?>')) return fieldVal;
      }
    }
    return '<?>';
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
          } else for (const method of this.methods(name)) visit(method);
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
