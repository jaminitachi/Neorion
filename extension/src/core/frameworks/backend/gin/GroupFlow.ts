import { posix } from 'node:path';
import type { Node } from 'web-tree-sitter';
import type { BackendEndpoint, BackendIndex, BackendIssue, BackendLayer, Site } from '../BackendTypes';
import { ginModule } from '../../BackendProbe';
import { children, field, fields, goString } from '../treesitter/GoSyntax';
import { declarationName, type Declaration, type GoFile, type GoPackages } from './GoPackages';

// A guard marks code that may not run: a branch body, or the rest of an invocation after a possible early return.
// A return guard records the engines its early return may hand back to callers (returned or stored where tracked).
// A return guard created after any call that may serve an engine never exempts later registrations: the served engine
// already lacks them on that path.
type Guard = { id: number; kind: 'branch' | 'return'; call: number; leaks?: Set<Origin>; served?: boolean };
// Guards active where an engine was created, and the invocations enclosing it. They cannot separate its routes.
type Origin = { guards: Set<number>; calls: Set<number> };
type RawLayer = { layer: BackendLayer; guards: Guard[] };
type Group = {
  kind: 'group'; path: string; engine: boolean; layers: number[]; issues: BackendIssue[]; routes: BackendEndpoint[];
  origin: Origin; byValue?: boolean;
};
type ObjectValue = { kind: 'object'; type: string; members: Map<string, Value>; pointer?: boolean };
type Reference = {
  kind: 'reference'; name: string; def?: Declaration; receiver?: Value; call?: string;
  closure?: Map<string, Value>;
};
type Package = { kind: 'package'; path: string; name: string };
type Sequence = { kind: 'sequence'; values: Value[] };
type Address = { kind: 'address'; target: Node; frame: Frame };
type Value = string | Group | ObjectValue | Reference | Package | Sequence | Address | undefined;
type GroupState = Pick<Group, 'layers' | 'issues'>;
type Frame = {
  file: GoFile; locals: Map<string, Value>; declared: Set<string>; calls: Declaration[];
  via: string[]; conditional: boolean; mutations?: Map<Group, GroupState>;
  guards: Guard[]; invocations: number[];
  // Values a caller can still observe when this invocation returns: receiver, arguments and captured variables.
  roots: Value[]; captured: string[];
};
type Result = { value: Value; leaks?: Set<Origin> };
type Argument = { value: Value; node: Node; spread?: boolean };

const anyMethods = ['GET', 'POST', 'PUT', 'PATCH', 'HEAD', 'OPTIONS', 'DELETE', 'CONNECT', 'TRACE'];
const shortcuts = new Set(['GET', 'POST', 'PUT', 'PATCH', 'HEAD', 'OPTIONS', 'DELETE']);
const inert = new Set(['Run', 'RunTLS', 'RunUnix', 'RunFd', 'RunListener', 'RunQUIC', 'Handler', 'Routes',
  'BasePath', 'SetTrustedProxies', 'SetHTMLTemplate', 'LoadHTMLGlob', 'LoadHTMLFiles', 'SetFuncMap',
  'NoRoute', 'NoMethod', 'Static', 'StaticFS', 'StaticFile', 'StaticFileFS']);
const ginType = new Set(['Engine', 'RouterGroup', 'IRouter', 'IRoutes'].map(name => `${ginModule}#${name}`));
// Package members that create or name a router. Handler-only members such as Context cannot register routes.
const ginRouterMembers = new Set(['Engine', 'RouterGroup', 'IRouter', 'IRoutes', 'New', 'Default', 'CreateTestContext', 'CreateTestContextOnly']);
const site = (frame: Frame, node: Node): Site => ({ file: frame.file.path, line: node.startPosition.row + 1 });
const isGroup = (value: Value): value is Group => typeof value === 'object' && value.kind === 'group';
const goOperator = (node: Node) => field(node, 'operator')?.text ?? node.text[0];
const copyGroup = (group: Group): Group => ({ ...group, layers: [...group.layers], issues: [...group.issues], byValue: true });
const text = (node: Node) => node.text.replace(/\s*\r?\n[ \t]*/g, ' ');
const literal = (node: Node) => node.type === 'interpreted_string_literal' && node.text.includes('\\') ? undefined : goString(node.text);
const callName = (value: Value) => typeof value === 'object' && value.kind === 'reference' ? value.name : undefined;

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
  private readonly layers = new Map<string, number>();
  private readonly visited = new Set<Declaration>();
  private readonly unmatched: BackendIssue[] = [];
  private steps = 0;
  private exhausted = false;
  private readonly raw: RawLayer[] = [];
  private guardCount = 0;
  private invocationCount = 0;
  private readonly ginReach = new Map<string, boolean>();
  private methodsByName?: Map<string, Declaration[]>;
  // Returning early from main ends the program, so it never separates a served route from its layers.
  private readonly entryCalls = new Set<number>();
  // Set once any call named like a server start (Run*, Serve*, ListenAndServe*) has been evaluated.
  private served = false;

  constructor(private readonly packages: GoPackages, private readonly index: BackendIndex) {}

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
      for (const initializer of this.packages.initializers) {
        if (initializer.file.pkg === pkg) this.invoke(initializer, [], undefined, this.frame(initializer.file));
      }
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
    if (!this.index.endpoints.length) {
      for (const [key, def] of this.packages.functions) {
        const result = field(def.node, 'result');
        const returnsRouter = ginType.has(this.packages.resolveType(this.packages.typeKey(def.file, result)));
        if (this.visited.has(def) || !returnsRouter || key.includes('.', key.indexOf('#'))) continue;
        this.invoke(def, [], undefined, { ...this.frame(def.file), conditional: true });
      }
    }
    this.index.issues.push(...this.unmatched);
    for (const routes of this.registries) this.checkPaths(routes);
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
      else if (value.kind === 'object') stack.push(...value.members.values());
      else if (value.kind === 'sequence') stack.push(...value.values);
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

  private issue(frame: Frame, node: Node, reason: string, group?: Group) {
    const issue = { ...site(frame, node), reason };
    if (group) this.mutable(group, frame);
    (group?.issues ?? this.unmatched).push(issue);
  }

  private globalValue(key: string): Value {
    if (this.global.has(key)) return this.global.get(key);
    const binding = this.packages.globals.get(key);
    if (!binding || this.evaluating.has(key)) return;
    this.evaluating.add(key);
    const value = binding.value ? this.assignmentValue(binding.value, this.frame(binding.file)) :
      this.object(this.packages.typeKey(binding.file, field(binding.node, 'type')));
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
    if (pkg === ginModule || !this.packages.sourcePackages(pkg).length) return { kind: 'reference', name: display };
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
            return { kind: 'sequence', values: members.map(member => this.evaluate(member, frame)) };
          }
        }
        const object = this.object(this.packages.typeKey(frame.file, type));
        if (!object) return;
        const keys = [...this.packages.types.get(object.type)!.fields.keys()];
        members.forEach((member, index) => {
          const key = children(field(member, 'key'))[0]?.text ?? keys[index];
          const value = field(member, 'value') ?? member;
          if (key) object.members.set(key, this.assignmentValue(value, frame));
        });
        return object;
      }
      case 'call_expression': return this.call(node, frame);
    }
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
    let target: Value;
    let method = '';
    if (callee.type === 'selector_expression') {
      method = field(callee, 'field')!.text;
      if (isGroup(receiver)) return this.groupCall(receiver, method, args, node, frame);
      if (typeof receiver === 'object' && receiver.kind === 'package' && receiver.path === ginModule) {
        if (method === 'New' || method === 'Default') {
          const group: Group = { kind: 'group', path: '/', engine: true, layers: [], issues: [], routes: [],
            origin: { guards: new Set(frame.guards.map(guard => guard.id)), calls: new Set(frame.invocations) } };
          this.registries.push(group.routes);
          if (method === 'Default') {
            group.layers = ['Logger', 'Recovery'].map(name => this.layer(
              { kind: 'reference', name: `gin.${name}` }, node, frame, 'engine-middleware', 'app', 'gin.Default()'
            )!);
          }
          if (args.length) this.issue(frame, node, 'Gin engine options unresolved', group);
          return group;
        }
        target = { kind: 'reference', name: `gin.${method}` };
      } else if (typeof receiver === 'object' && receiver.kind === 'package') {
        target = this.symbol(receiver.path, method, callee.text);
      } else if (typeof receiver === 'object' && receiver.kind === 'object') {
        target = this.member(receiver, method);
      }
    } else {
      target = this.evaluate(callee, frame);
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
        return this.invoke(def, args, target.receiver, { ...frame, via }, target.closure);
      }
      this.escapeArguments(args, frame, node, callee.text);
      return { ...target, call: field(node, 'arguments') && text(field(node, 'arguments')!) };
    }
    this.escapeArguments(args, frame, node, callee.text);
    if (!receiver && /^(?:Use|Group|Handle|Any|Match|GET|POST|PATCH|PUT|DELETE|HEAD|OPTIONS)$/.test(method)) {
      this.issue(frame, node, `Gin receiver unresolved for ${callee.text}`);
    }
  }

  private escapeArguments(args: Argument[], frame: Frame, node: Node, callee: string) {
    const seen = new Set<object>();
    const escape = (value: Value) => {
      if (typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      if (isGroup(value)) {
        this.issue(frame, node, `unresolved registration call ${callee}`, value);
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
    for (const arg of args) escape(arg.value);
  }

  private carries(values: Value[]) {
    const seen = new Set<object>();
    const stack = [...values];
    while (stack.length) {
      const value = stack.pop();
      if (typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      // A reference without call arguments is a function value: a declared function, method value or closure.
      // Call results of functions that were not run (external calls, handler factories) are opaque values instead.
      if (isGroup(value) || value.kind === 'address' || value.kind === 'reference' && value.call === undefined) return true;
      if (value.kind === 'object') stack.push(...value.members.values());
      else if (value.kind === 'sequence') stack.push(...value.values);
    }
    return false;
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
    if (caller.calls.length >= 8 || caller.calls.includes(def)) {
      const reason = caller.calls.includes(def) ? 'recursive Gin registration call' : 'Gin registration call depth exceeded';
      if (groups.length) for (const group of groups) this.issue(caller, args.find(arg => arg.value === group)!.node, reason, group);
      // Function values (references, closures, method values) and values carrying engines reach Gin through calls
      // the name scan cannot follow, so any of them, or a function-typed parameter, keeps the cutoff partial.
      else if (closure || def.node.type === 'func_literal' || this.carries([receiver, ...args.map(arg => arg.value)]) ||
        children(field(def.node, 'parameters')).some(param => field(param, 'type')?.type === 'function_type') ||
        this.reachesGin(def)) this.issue(this.frame(def.file), def.node, reason);
      return;
    }
    const frame: Frame = { ...caller, file: def.file, locals: new Map(closure), declared: new Set(), calls: [...caller.calls, def],
      invocations: [...caller.invocations, ++this.invocationCount], roots: [receiver, ...args.map(arg => arg.value)],
      captured: [...closure?.keys() ?? []] };
    this.visited.add(def);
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
          const value = args[index++]?.value;
          const type = field(param, 'type');
          const byValue = !this.packages.isPointer(def.file, type) &&
            ['RouterGroup', 'Engine'].some(name => this.packages.resolveType(this.packages.typeKey(def.file, type)) === `${ginModule}#${name}`);
          frame.locals.set(name.text, byValue && isGroup(value) ? copyGroup(value) : value);
        }
      }
    }
    const body = field(def.node, 'body');
    const result = body && this.statements(body, frame)?.value;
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
        const values = children(field(node, 'right')).map(value => this.assignmentValue(value, frame));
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
        // Only a return inside a branch of this invocation is early. Record what its caller could receive.
        if (!frame.guards.some(guard => guard.kind === 'branch' && guard.call === call)) return { value: values[0] };
        const named = values.length ? [] : [...frame.locals.values()];
        const captured = frame.captured.map(name => frame.locals.get(name));
        return { value: values[0], leaks: this.reachable([...values, ...named, ...frame.roots, ...captured, ...this.global.values()]) };
      }
      case 'if_statement':
      case 'for_statement':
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
        const a = this.constant(left, frame);
        const b = this.constant(right, frame);
        if (typeof a !== 'string' || typeof b !== 'string') return;
        return operator === '==' ? a === b : a !== b;
      }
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
    for (const child of children(node)) {
      if (initializer?.equals(child) || condition?.equals(child)) continue;
      const branch: Frame = {
        ...outer, locals: new Map(outer.locals), declared: new Set(), conditional: true, mutations: new Map(),
        guards: [...outer.guards, this.guard('branch', outer)]
      };
      const result = this.statements(child, branch);
      // A nested conditional that may return leaves its return guard on the branch.
      const nested = branch.guards.filter(guard => guard.kind === 'return' && !outer.guards.includes(guard));
      if (result || nested.length) mayReturn = true;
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
        else frame.locals.set(name, undefined);
      }
    }
    frame.conditional ||= mayReturn;
    if (mayReturn) frame.guards = [...frame.guards, { ...this.guard('return', frame), leaks, served: this.served }];
    for (const [group, changes] of alternatives) {
      this.mutable(group, frame);
      for (const change of changes) {
        group.layers.push(...change.layers);
        group.issues.push(...change.issues);
      }
    }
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
        if (frame.conditional && (isGroup(previous) || isGroup(value))) {
          this.issue(frame, left, 'conditional assignment of Gin router field', isGroup(previous) ? previous : undefined);
        } else base.members.set(name, frame.conditional ? undefined : value);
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

  private groupCall(group: Group, method: string, args: Argument[], node: Node, frame: Frame): Value {
    const callee = field(node, 'function')!.text;
    if (method === 'Use') {
      this.mutable(group, frame);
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
    const relative = args[pathIndex]?.value;
    current.path = joinGin(group.path, typeof relative === 'string' ? relative : '<?>');
    if (typeof relative !== 'string' || relative.includes('<?>')) {
      this.issue(frame, node, method === 'Group' ? 'prefix unresolved' : 'route path unresolved', current);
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
    const routeGuards = new Set(this.relevant(frame.guards, current).map(guard => guard.id));
    const conditions: BackendIssue[] = routeGuards.size ? [{ ...binding, reason: 'conditional registration' }] : [];
    const chain = current.layers.map(id => {
      const { layer, guards } = this.raw[id];
      if (!this.relevant(guards, current).some(guard => !routeGuards.has(guard.id))) return this.intern(layer);
      conditions.push({ file: layer.file, line: layer.line, reason: 'conditional registration' });
      return this.intern({ ...layer, flags: ['cond'] });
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
        notes: frame.via.length ? [`# registered via: ${frame.via.join(' > ')}`] : undefined,
        flags: routeGuards.size ? ['cond'] : undefined
      };
      this.index.endpoints.push(endpoint);
      group.routes.push(endpoint);
      for (const issue of [...current.issues, ...conditions]) this.index.issues.push({ ...issue, endpoints: [id] });
    }
    return group;
  }

  // Over-approximates whether a call can reach Gin registration: it, or anything it may call or read by name, names a
  // router type, creates an engine, or takes a type that holds one. Unknown or very large reach counts as reachable.
  private reachesGin(start: Declaration): boolean {
    const key = (declaration: Declaration) => `${declaration.file.path}:${declaration.node.startIndex}`;
    const known = this.ginReach.get(key(start));
    if (known !== undefined) return known;
    if (!this.methodsByName) {
      this.methodsByName = new Map();
      for (const [name, declaration] of this.packages.functions) {
        const member = name.slice(name.indexOf('#') + 1);
        if (!member.includes('.')) continue;
        const method = member.slice(member.lastIndexOf('.') + 1);
        this.methodsByName.set(method, [...this.methodsByName.get(method) ?? [], declaration]);
      }
    }
    const seen = new Map<string, Declaration>([[key(start), start]]);
    const queue = [start];
    const visit = (declaration: Declaration | undefined) => {
      if (declaration && !seen.has(key(declaration))) {
        seen.set(key(declaration), declaration);
        queue.push(declaration);
      }
    };
    const types = new Set<string>();
    const typeReaches = (type: string): boolean => {
      type = this.packages.resolveType(type);
      if (ginType.has(type)) return true;
      if (types.has(type)) return false;
      types.add(type);
      return (this.packages.typeRefs.get(type) ?? []).some(typeReaches);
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
        stack.push(...children(current));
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
          } else for (const method of this.methodsByName.get(name) ?? []) visit(method);
        } else if (current.type === 'identifier') {
          visit(this.packages.functions.get(`${file.pkg}#${current.text}`));
          visit(this.packages.globals.get(`${file.pkg}#${current.text}`));
          const dot = file.imports.get('.');
          if (dot) visit(this.packages.functions.get(`${dot}#${current.text}`) ?? this.packages.globals.get(`${dot}#${current.text}`));
        }
      }
    }
    if (reaches) this.ginReach.set(key(start), true);
    else for (const id of seen.keys()) this.ginReach.set(id, false);
    return reaches;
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
