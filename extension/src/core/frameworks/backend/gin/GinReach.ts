import type { Node } from 'web-tree-sitter';
import { ginModule } from '../../BackendProbe';
import { children, field, fields } from '../treesitter/GoSyntax';
import type { Declaration, GoFile, GoPackages } from './GoPackages';

const ginType = new Set(['Engine', 'RouterGroup', 'IRouter', 'IRoutes'].map(name => `${ginModule}#${name}`));
// Package members that create or name a router. Handler-only members such as Context cannot register routes.
const ginRouterMembers = new Set(['Engine', 'RouterGroup', 'IRouter', 'IRoutes', 'New', 'Default', 'CreateTestContext', 'CreateTestContextOnly']);
const predeclared = new Set(['bool', 'byte', 'rune', 'string', 'error', 'any', 'int', 'int8', 'int16', 'int32', 'int64', 'uint',
  'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'float32', 'float64', 'complex64', 'complex128']);
const registration = /^(?:Use|Group|Handle|Any|Match|GET|POST|PATCH|PUT|DELETE|HEAD|OPTIONS)$/;
const functionNodes = new Set(['function_declaration', 'method_declaration', 'func_literal']);

// What a name inside a function may be bound to: a declared type, an expression (the index-th value of a multi-value
// call), or something not modeled (a range variable, a type switch alias).
type Binding = { kind: 'type'; node: Node } | { kind: 'value'; node: Node; index: number } | { kind: 'unknown' };
// `commands` names the CLI libraries whose command literals (with their Run or Action hooks) a declaration builds, and
// `executes` those whose command tree it runs (cobra Execute, urfave/cli Run).
type Facts = { seed: boolean; edges: Set<string>; reads: Set<string>; writes: Set<string>; commands: Set<Cli>; executes: Set<Cli> };
type Cli = 'cobra' | 'urfave';
const cobraModule = 'github.com/spf13/cobra';
const urfaveModule = /^github\.com\/urfave\/cli(?:\/v[23])?$/;
const hooks: Record<Cli, RegExp> = {
  cobra: /^(?:Persistent)?(?:Pre|Post)?Run(?:E)?$/, urfave: /^(?:Action|Before|After|Commands|Subcommands)$/
};
const cliOf = (type: string): Cli | undefined => type === `${cobraModule}#Command` ? 'cobra' :
  urfaveModule.test(type.slice(0, type.indexOf('#'))) && /#(?:App|Command)$/.test(type) ? 'urfave' : undefined;
type Lookup = Declaration[] | 'none' | 'unknown';

// Syntax nodes the whole analysis may visit, and how deep type lookups through embedded types may recurse. Past either,
// every declaration counts as reaching Gin (the forward search then follows every call, as without this analysis) and
// `exhausted` is set so that answers are partial.
const workBudget = 20_000_000;
const maxTypeDepth = 200;

const keyOf = ({ file, node }: Declaration) => `${file.path}:${node.startIndex}:${node.endIndex}:${node.type}`;

// The static call graph of the module, walked backward from Gin engine construction and router use.
//
// A declaration is a seed when it creates or names a Gin router: gin.New/gin.Default, a router type, a type that embeds
// one or an interface or named type that mentions one, or a struct field whose type holds one. Every function, method and
// package-level variable that may call or read a seed, directly or through other declarations, reaches Gin.
//
// Methods resolve through the static type of their receiver expression when it is known (a receiver, a parameter, a
// local initialized from a composite literal or a call with a declared result, a struct field); a method of a library type
// adds no edge. When the type is unknown or an interface, every method of that name in the module is a callee.
//
// A CLI runs the hooks of the command os.Args selects: running a cobra or urfave/cli command tree is an edge to every
// declaration that builds a command literal of that library, so the command that serves Gin connects main to its engine.
export class GinReach {
  private readonly nodes = new Map<string, Declaration>();
  private builders?: Map<Cli, string[]>;
  private readonly facts = new Map<string, Facts>();
  private reaching?: Set<string>;
  private invoking?: Set<string>;
  private read?: Set<string>;
  private readonly memo = new Map<string, boolean>();
  private readonly invokeMemo = new Map<string, boolean>();
  private readonly methodsByName = new Map<string, Declaration[]>();
  private readonly structs = new Map<string, { file: GoFile; fields: { names: string[]; type: Node; embedded: boolean }[] }>();
  private readonly holdsMemo = new Map<string, boolean>();
  private readonly reachMemo = new Map<string, boolean>();
  private readonly scopes = new Map<string, Map<string, Binding[]>>();
  private routerFields?: Set<string>;
  private work = 0;
  exhausted = false;

  // `engineGetter`: whether a node is a call of a library's engine getter (`lib.GetEngine()`, see GroupFlow libraryGetter).
  constructor(private readonly packages: GoPackages, private readonly engineGetter?: (file: GoFile, node: Node) => boolean) {
    for (const [key, declaration] of packages.functions) {
      this.nodes.set(keyOf(declaration), declaration);
      const member = key.slice(key.indexOf('#') + 1);
      if (!member.includes('.')) continue;
      const method = member.slice(member.lastIndexOf('.') + 1);
      const list = this.methodsByName.get(method);
      if (list) list.push(declaration);
      else this.methodsByName.set(method, [declaration]);
    }
    for (const initializer of packages.initializers) this.nodes.set(keyOf(initializer), initializer);
    for (const binding of packages.globals.values()) this.nodes.set(keyOf(binding), binding);
    for (const [key, { file, node }] of packages.typeNodes) {
      if (node.type !== 'struct_type') continue;
      const members = children(children(node)[0]).filter(member => member.type === 'field_declaration').map(member => {
        const names = fields(member, 'name').map(name => name.text);
        return { names, type: field(member, 'type')!, embedded: !names.length };
      }).filter(member => member.type);
      this.structs.set(key, { file, fields: members });
    }
  }

  // Whether code may reach Gin: create an engine, or register routes or middleware on a router.
  reaches(start: Declaration): boolean {
    if (this.exhausted) return true;
    const result = this.test(start, this.reachingSet(), this.memo);
    return this.exhausted || result;
  }

  // The declarations a call expression in the analyzed source calls, resolved as the call graph resolves its edges: a
  // function of its own package or of an imported one, or a method through the static type of its receiver. Undefined
  // when the callee is a local function value or the receiver's type is not statically known (an interface, a value of
  // unknown origin): such a call is never taken as a caller.
  callees(file: GoFile, call: Node): Declaration[] | undefined {
    const callee = field(call, 'function');
    if (callee?.type === 'identifier') {
      if (this.local(file, callee, callee.text)) return;
      const own = this.packages.functions.get(`${file.pkg}#${callee.text}`);
      const dot = file.imports.get('.');
      const found = own ?? (dot ? this.packages.functions.get(`${dot}#${callee.text}`) : undefined);
      return found ? [found] : undefined;
    }
    if (callee?.type !== 'selector_expression') return;
    const operand = field(callee, 'operand');
    const name = field(callee, 'field')?.text ?? '';
    if (!operand) return;
    const imported = operand.type === 'identifier' && !this.local(file, operand, operand.text) ? file.imports.get(operand.text) : undefined;
    if (imported) {
      const found = this.packages.functions.get(`${imported}#${name}`);
      return found ? [found] : undefined;
    }
    const type = this.typeOf(file, operand, 0, new Set());
    const methods = type ? this.method(type, name, new Set()) : 'unknown';
    return Array.isArray(methods) ? methods : undefined;
  }

  // The statically known type of an expression (see typeOf).
  typeOfExpression(file: GoFile, node: Node): string | undefined {
    return this.typeOf(file, node, 0, new Set());
  }

  // Whether a call should be followed: it reaches Gin, runs a CLI command tree, or may write a package-level variable that
  // code reaching Gin (or a function such code calls) reads, such as a configuration value read when routes are registered.
  invokes(start: Declaration): boolean {
    if (this.exhausted) return true;
    const result = this.invokesWithin(start);
    return this.exhausted || result;
  }

  private invokesWithin(start: Declaration): boolean {
    const read = this.read ??= this.readSet();
    // Running a CLI command tree is always followed: it decides which command's hooks run, and names why none reaches Gin.
    const invoking = this.invoking ??= this.closure(key => this.fact(key).seed || this.fact(key).executes.size > 0 ||
      [...this.fact(key).writes].some(global => read.has(global)));
    const key = keyOf(start);
    if (this.nodes.has(key)) return invoking.has(key);
    return this.test(start, invoking, this.invokeMemo) || [...this.scan(start, true).writes].some(global => read.has(global));
  }

  private reachingSet() {
    return this.reaching ??= this.closure(key => this.fact(key).seed);
  }

  // Package-level variables read by code reaching Gin or by anything it calls, however deep (a getter returning a
  // configured prefix).
  private readSet() {
    const read = new Set<string>();
    const seen = new Set(this.reachingSet());
    const queue = [...seen];
    while (queue.length) {
      const facts = this.fact(queue.pop()!);
      for (const global of facts.reads) read.add(global);
      for (const edge of facts.edges) {
        if (seen.has(edge)) continue;
        seen.add(edge);
        queue.push(edge);
      }
    }
    return read;
  }

  private test(start: Declaration, set: Set<string>, memo: Map<string, boolean>) {
    const key = keyOf(start);
    if (this.nodes.has(key)) return set.has(key);
    const known = memo.get(key);
    if (known !== undefined) return known;
    const facts = this.scan(start, true);
    const result = facts.seed || [...this.targets(facts)].some(edge => set.has(edge));
    memo.set(key, result);
    return result;
  }

  private fact(key: string): Facts {
    let facts = this.facts.get(key);
    if (!facts) {
      facts = this.scan(this.nodes.get(key)!, false);
      this.facts.set(key, facts);
    }
    return facts;
  }

  private targets(facts: Facts): Iterable<string> {
    if (!facts.executes.size) return facts.edges;
    if (!this.builders) {
      this.builders = new Map();
      for (const key of this.nodes.keys()) {
        for (const cli of this.fact(key).commands) {
          const list = this.builders.get(cli);
          if (list) list.push(key);
          else this.builders.set(cli, [key]);
        }
      }
    }
    const targets = [...facts.edges];
    for (const cli of facts.executes) for (const key of this.builders.get(cli) ?? []) targets.push(key);
    return targets;
  }

  // Every graph node from which a node satisfying `seed` is reachable along call or read edges.
  private closure(seed: (key: string) => boolean) {
    const callers = new Map<string, string[]>();
    const result = new Set<string>();
    const queue: string[] = [];
    for (const key of this.nodes.keys()) {
      for (const edge of this.targets(this.fact(key))) {
        const list = callers.get(edge);
        if (list) list.push(key);
        else callers.set(edge, [key]);
      }
      if (seed(key)) {
        result.add(key);
        queue.push(key);
      }
    }
    while (queue.length) {
      for (const caller of callers.get(queue.pop()!) ?? []) {
        if (result.has(caller)) continue;
        result.add(caller);
        queue.push(caller);
      }
    }
    return result;
  }

  private scan({ file, node: root }: Declaration, partial: boolean): Facts {
    const facts: Facts = { seed: false, edges: new Set(), reads: new Set(), writes: new Set(), commands: new Set(), executes: new Set() };
    const imports = [...file.imports.values()];
    const runs: [Cli, RegExp][] = [];
    if (imports.includes(cobraModule)) runs.push(['cobra', /^Execute(?:Context)?C?$/]);
    if (imports.some(path => urfaveModule.test(path))) runs.push(['urfave', /^Run(?:Context)?$/]);
    const gin = (name: string) => file.imports.get(name)?.startsWith(ginModule) ?? false;
    if (gin('.')) facts.seed = true;
    // A router a library hands out (`lib.Engine().GET(...)`, see GroupFlow anchor) in a file importing Gin.
    const ginFile = imports.some(path => path.startsWith(ginModule));
    const edge = (declaration: Declaration | undefined) => {
      if (declaration) facts.edges.add(keyOf(declaration));
    };
    const global = (key: string) => {
      const binding = this.packages.globals.get(key);
      if (!binding) return false;
      edge(binding);
      facts.reads.add(key);
      return true;
    };
    const stack = [root];
    while (stack.length) {
      if (++this.work > workBudget) {
        this.exhausted = true;
        break;
      }
      const node = stack.pop()!;
      for (const child of children(node)) stack.push(child);
      if (node.type === 'qualified_type') {
        const pkg = field(node, 'package')?.text ?? '';
        if (gin(pkg) ? ginRouterMembers.has(field(node, 'name')?.text ?? '') : this.holds(this.packages.typeKey(file, node))) facts.seed = true;
      } else if (node.type === 'type_identifier') {
        if (this.holds(this.packages.typeKey(file, node))) facts.seed = true;
      } else if (node.type === 'composite_literal') {
        // A command literal, or a slice of them (`[]*cli.Command{{Name: "web", Action: serve}}`).
        let type = field(node, 'type');
        if (type?.type === 'slice_type' || type?.type === 'array_type') type = field(type, 'element');
        const cli = cliOf(this.packages.resolveType(this.packages.typeKey(file, type ?? undefined)));
        if (cli) facts.commands.add(cli);
      }
      if (node.type === 'selector_expression') {
        const operand = field(node, 'operand');
        const name = field(node, 'field')?.text ?? '';
        // Running a command tree: a method of that name on a value of a CLI type, or of a type not known here.
        if (runs.some(([, pattern]) => pattern.test(name)) && operand) {
          const imported = operand.type === 'identifier' && !this.local(file, operand, operand.text) && file.imports.has(operand.text);
          const type = imported ? undefined : this.typeOf(file, operand, 0, new Set());
          // A value a library other than the CLI returns (`template.ParseFiles(...)` then `t.Execute(w, data)`) is not
          // a command.
          const library = !imported && !type && this.libraryResult(file, operand);
          for (const [cli, pattern] of runs) {
            if (!imported && !library && pattern.test(name) && (!type || cliOf(type) === cli)) facts.executes.add(cli);
          }
        }
        // A hook set on a command value (`cmd.RunE = serve`, `app.Action = serve`).
        for (const [cli] of runs) if (hooks[cli].test(name)) facts.commands.add(cli);
        const imported = operand?.type === 'identifier' && !this.local(file, operand, operand.text) ? file.imports.get(operand.text) : undefined;
        if (imported?.startsWith(ginModule)) {
          if (ginRouterMembers.has(name)) facts.seed = true;
        } else if (imported) {
          edge(this.packages.functions.get(`${imported}#${name}`));
          global(`${imported}#${name}`);
        } else if (operand) {
          const type = this.typeOf(file, operand, 0, new Set());
          if (type) {
            if (this.holds(type) || this.fieldHolds(type, name)) facts.seed = true;
            const methods = this.method(type, name, new Set());
            for (const method of methods === 'unknown' ? this.methodsByName.get(name) ?? [] : methods === 'none' ? [] : methods) edge(method);
          } else {
            if (this.routerField(name) || (registration.test(name) || name === 'Handlers') &&
              (ginFile ? this.libraryResult(file, operand, true) : this.engineResult(file, operand))) facts.seed = true;
            for (const method of this.methodsByName.get(name) ?? []) edge(method);
          }
        }
      } else if (node.type === 'identifier') {
        if (node.parent?.type === 'selector_expression' && field(node.parent, 'operand')?.equals(node) && file.imports.has(node.text) &&
          !this.local(file, node, node.text)) continue;
        const local = this.local(file, node, node.text);
        if (!local) {
          edge(this.packages.functions.get(`${file.pkg}#${node.text}`));
          global(`${file.pkg}#${node.text}`);
          const dot = file.imports.get('.');
          if (dot) {
            edge(this.packages.functions.get(`${dot}#${node.text}`));
            global(`${dot}#${node.text}`);
          }
        } else if (partial) {
          // A variable captured from an enclosing function, such as a router a closure registers routes on.
          const type = this.typeOf(file, node, 0, new Set());
          if (type && this.holds(type)) facts.seed = true;
        }
      }
      const written = node.type === 'assignment_statement' ? children(field(node, 'left')) :
        node.type === 'inc_statement' || node.type === 'dec_statement' ? children(node).slice(0, 1) :
          node.type === 'unary_expression' && field(node, 'operator')?.text === '&' ? [field(node, 'operand')!] : [];
      for (const target of written) {
        const key = target && this.root(file, target);
        if (key) facts.writes.add(key);
      }
    }
    return facts;
  }

  // Whether an expression is, or a local is only ever bound to, the result of calling a standard library function (its
  // import path has no dot in its first element). Another module's package may return a CLI command.
  // With `any`, a package of any module outside the analyzed source (but Gin) counts, and so does its package variable.
  private libraryResult(file: GoFile, node: Node, any = false): boolean {
    const call = (value: Node) => {
      if (value.type !== 'call_expression' && !(any && value.type === 'selector_expression')) return false;
      const callee = value.type === 'call_expression' ? field(value, 'function') : value;
      const operand = callee?.type === 'selector_expression' ? field(callee, 'operand') : undefined;
      if (operand?.type !== 'identifier' || this.local(file, operand, operand.text)) return false;
      const path = file.imports.get(operand.text);
      return !!path && (any ? !path.startsWith(ginModule) : !path.split('/')[0].includes('.')) && !this.packages.sourcePackages(path).length;
    };
    if (node.type !== 'identifier') return call(node);
    const bindings = this.bindings(file, node, node.text);
    return bindings.length > 0 && bindings.every(binding => binding.kind === 'value' && binding.index <= 1 && call(binding.node));
  }

  // In a file not importing Gin: a library's engine (`lib.GetEngine()`, or a local holding only that), which code there
  // may add routes or middleware to.
  private engineResult(file: GoFile, node: Node): boolean {
    if (!this.engineGetter) return false;
    if (node.type !== 'identifier') return this.engineGetter(file, node);
    const bindings = this.bindings(file, node, node.text);
    return bindings.length > 0 && bindings.every(binding => binding.kind === 'value' && binding.index === 0 && this.engineGetter!(file, binding.node));
  }

  // The package-level variable an assignment target, increment or address-of operand writes, if any.
  private root(file: GoFile, node: Node): string | undefined {
    let current: Node | undefined = node;
    while (current) {
      if (current.type === 'identifier') {
        const key = `${file.pkg}#${current.text}`;
        return !this.local(file, current, current.text) && this.packages.globals.has(key) ? key : undefined;
      }
      if (current.type === 'selector_expression') {
        const operand = field(current, 'operand');
        const imported = operand?.type === 'identifier' && !this.local(file, operand, operand.text) ? file.imports.get(operand.text) : undefined;
        if (imported) {
          const key = `${imported}#${field(current, 'field')?.text}`;
          return this.packages.globals.has(key) ? key : undefined;
        }
        current = operand;
      } else if (current.type === 'index_expression' || current.type === 'parenthesized_expression' ||
        current.type === 'unary_expression' && field(current, 'operator')?.text === '*') {
        current = field(current, 'operand') ?? children(current)[0];
      } else return;
    }
  }

  // Whether a name at a node is bound inside its enclosing functions (a parameter, receiver or local variable).
  private local(file: GoFile, node: Node, name: string) {
    return this.bindings(file, node, name).length > 0;
  }

  private bindings(file: GoFile, at: Node, name: string): Binding[] {
    const found: Binding[] = [];
    let outermost: Node | undefined;
    for (let current: Node | null = at.parent; current; current = current.parent) {
      if (!functionNodes.has(current.type)) continue;
      outermost = current;
      for (const list of [field(current, 'receiver'), field(current, 'parameters'), field(current, 'result')]) {
        if (list?.type !== 'parameter_list') continue;
        for (const param of children(list)) {
          if (fields(param, 'name').some(bound => bound.text === name)) {
            const type = field(param, 'type');
            found.push(type && param.type !== 'variadic_parameter_declaration' ? { kind: 'type', node: type } : { kind: 'unknown' });
          }
        }
      }
    }
    if (!outermost) return found;
    const key = `${file.path}:${outermost.startIndex}`;
    let scope = this.scopes.get(key);
    if (!scope) {
      scope = new Map();
      this.scopes.set(key, scope);
      const add = (bound: string, binding: Binding) => scope!.set(bound, [...scope!.get(bound) ?? [], binding]);
      const stack = [outermost];
      while (stack.length) {
        const node = stack.pop()!;
        stack.push(...children(node));
        if (node.type === 'short_var_declaration' || node.type === 'var_spec' || node.type === 'const_spec') {
          const names = node.type === 'short_var_declaration' ? children(field(node, 'left')) : fields(node, 'name');
          const values = children(field(node, node.type === 'short_var_declaration' ? 'right' : 'value'));
          const type = node.type === 'short_var_declaration' ? undefined : field(node, 'type');
          names.forEach((bound, index) => add(bound.text, type ? { kind: 'type', node: type } :
            values.length === names.length ? { kind: 'value', node: values[index], index: 0 } :
              values.length === 1 ? { kind: 'value', node: values[0], index } : { kind: 'unknown' }));
        } else if (node.type === 'range_clause' || node.type === 'type_switch_statement' || node.type === 'receive_statement') {
          const left = node.type === 'type_switch_statement' ? field(node, 'alias') : field(node, 'left');
          for (const bound of children(left)) if (bound.type === 'identifier') add(bound.text, { kind: 'unknown' });
        }
      }
    }
    return [...found, ...scope.get(name) ?? []];
  }

  // The named type of an expression, when it is statically evident.
  private typeOf(file: GoFile, node: Node, depth: number, seen: Set<string>): string | undefined {
    if (depth > 8) return;
    const id = `${file.path}:${node.startIndex}:${node.type}`;
    if (seen.has(id)) return;
    seen.add(id);
    const resolve = (type: Node | undefined) => {
      const key = type && this.packages.typeKey(file, type);
      return key ? this.packages.resolveType(key) : undefined;
    };
    switch (node.type) {
      case 'parenthesized_expression': {
        const inner = children(node)[0];
        return inner && this.typeOf(file, inner, depth + 1, seen);
      }
      case 'unary_expression': {
        const operator = field(node, 'operator')?.text;
        const operand = field(node, 'operand');
        return (operator === '&' || operator === '*') && operand ? this.typeOf(file, operand, depth + 1, seen) : undefined;
      }
      case 'composite_literal': return resolve(field(node, 'type'));
      case 'type_assertion_expression': return resolve(field(node, 'type'));
      case 'identifier': {
        const bindings = this.bindings(file, node, node.text);
        if (!bindings.length) {
          if (file.imports.has(node.text)) return;
          const binding = this.packages.globals.get(`${file.pkg}#${node.text}`);
          if (!binding) return;
          const type = field(binding.node, 'type');
          return type ? resolve(type) : binding.value ? this.typeOf(binding.file, binding.value, depth + 1, seen) : undefined;
        }
        const types = new Set(bindings.map(binding => binding.kind === 'type' ? resolve(binding.node) :
          binding.kind === 'value' ? this.valueType(file, binding.node, binding.index, depth + 1, seen) : undefined));
        return types.size === 1 ? [...types][0] : undefined;
      }
      case 'selector_expression': {
        const operand = field(node, 'operand');
        const name = field(node, 'field')?.text ?? '';
        if (!operand) return;
        const imported = operand.type === 'identifier' && !this.local(file, operand, operand.text) ? file.imports.get(operand.text) : undefined;
        if (imported) {
          const binding = this.packages.globals.get(`${imported}#${name}`);
          const type = binding && field(binding.node, 'type');
          return type ? this.packages.resolveType(this.packages.typeKey(binding.file, type)) :
            binding?.value ? this.typeOf(binding.file, binding.value, depth + 1, seen) : undefined;
        }
        const base = this.typeOf(file, operand, depth + 1, seen);
        return base ? this.fieldType(base, name, new Set()) : undefined;
      }
      case 'call_expression': return this.valueType(file, node, 0, depth, seen);
    }
  }

  // The type of the index-th value of an expression (a call with several results).
  private valueType(file: GoFile, node: Node, index: number, depth: number, seen: Set<string>): string | undefined {
    if (node.type !== 'call_expression') return index === 0 ? this.typeOf(file, node, depth, seen) : undefined;
    const callee = field(node, 'function');
    if (!callee) return;
    if (callee.type === 'identifier' && callee.text === 'new' && !this.local(file, callee, 'new')) {
      const type = children(field(node, 'arguments'))[0];
      const key = type && this.packages.typeKey(file, type);
      return key ? this.packages.resolveType(key) : undefined;
    }
    let declaration: Declaration | undefined;
    if (callee.type === 'identifier' && !this.local(file, callee, callee.text)) {
      declaration = this.packages.functions.get(`${file.pkg}#${callee.text}`);
      // A conversion to a declared type.
      if (!declaration && this.packages.typeNodes.has(`${file.pkg}#${callee.text}`)) return `${file.pkg}#${callee.text}`;
    } else if (callee.type === 'selector_expression') {
      const operand = field(callee, 'operand');
      const name = field(callee, 'field')?.text ?? '';
      const imported = operand?.type === 'identifier' && !this.local(file, operand, operand.text) ? file.imports.get(operand.text) : undefined;
      if (imported?.startsWith(ginModule)) return name === 'New' || name === 'Default' ? `${ginModule}#Engine` : undefined;
      if (imported) declaration = this.packages.functions.get(`${imported}#${name}`);
      else if (operand) {
        const base = this.typeOf(file, operand, depth + 1, seen);
        if (base && ginType.has(base)) return name === 'Group' ? `${ginModule}#RouterGroup` : `${ginModule}#IRoutes`;
        const methods = base ? this.method(base, name, new Set()) : 'unknown';
        if (Array.isArray(methods) && methods.length === 1) declaration = methods[0];
      }
    }
    if (!declaration) return;
    const result = field(declaration.node, 'result');
    if (!result) return;
    const types = result.type === 'parameter_list' ?
      children(result).flatMap(param => Array(Math.max(fields(param, 'name').length, 1)).fill(field(param, 'type'))) : [result];
    const type = types[index];
    const key = type && this.packages.typeKey(declaration.file, type);
    return key ? this.packages.resolveType(key) : undefined;
  }

  private fieldType(type: string, name: string, seen: Set<string>): string | undefined {
    if (seen.has(type) || seen.size > maxTypeDepth) return;
    seen.add(type);
    const struct = this.structs.get(type);
    if (!struct) return;
    for (const member of struct.fields) {
      if (member.names.includes(name)) {
        const key = this.packages.typeKey(struct.file, member.type);
        return key ? this.packages.resolveType(key) : undefined;
      }
    }
    for (const member of struct.fields.filter(member => member.embedded)) {
      const key = this.packages.resolveType(this.packages.typeKey(struct.file, member.type));
      if (key.split('#').at(-1) === name) return key;
      const found = this.fieldType(key, name, seen);
      if (found) return found;
    }
  }

  // The methods a selector on a value of the given type may name. 'none' for a field or a method of a library type,
  // 'unknown' when the type does not decide it (an interface, an embedded interface or library type, a type parameter).
  private method(type: string, name: string, seen: Set<string>): Lookup {
    const own = this.packages.functions.get(`${type}.${name}`);
    if (own) return [own];
    if (seen.has(type)) return 'none';
    if (seen.size > maxTypeDepth) return 'unknown';
    seen.add(type);
    const pkg = type.slice(0, type.indexOf('#'));
    const local = this.packages.sourcePackages(pkg).length > 0;
    if (!local) return 'none';
    const struct = this.structs.get(type);
    if (!struct) {
      const declared = this.packages.typeNodes.get(type);
      if (!declared) return predeclared.has(type.slice(type.indexOf('#') + 1)) ? 'none' : 'unknown';
      return declared.node.type === 'interface_type' ? 'unknown' : 'none';
    }
    if (struct.fields.some(member => !member.embedded && member.names.includes(name))) return 'none';
    const found: Declaration[] = [];
    for (const member of struct.fields.filter(member => member.embedded)) {
      const key = this.packages.resolveType(this.packages.typeKey(struct.file, member.type));
      if (!key) return 'unknown';
      const inner = this.method(key, name, seen);
      if (inner === 'unknown') return 'unknown';
      if (inner !== 'none') for (const declaration of inner) found.push(declaration);
    }
    return found.length ? found : 'none';
  }

  // A type that holds a router itself: a Gin router type, a struct embedding one, or a declared non-struct type (an
  // interface, a function or slice type) that mentions one.
  private holds(type: string, depth = 0): boolean {
    type = this.packages.resolveType(type);
    if (depth > maxTypeDepth) {
      this.exhausted = true;
      return true;
    }
    if (ginType.has(type)) return true;
    if (!type || type.startsWith(ginModule)) return false;
    const known = this.holdsMemo.get(type);
    if (known !== undefined) return known;
    this.holdsMemo.set(type, false);
    const struct = this.structs.get(type);
    const result = struct ? struct.fields.some(member => member.embedded && this.holds(this.packages.typeKey(struct.file, member.type), depth + 1)) :
      this.packages.typeNodes.has(type) && this.typeReaches(type);
    this.holdsMemo.set(type, result);
    return result;
  }

  // Whether a type mentions a router type, directly or through the types it mentions.
  private typeReaches(start: string): boolean {
    const known = this.reachMemo.get(start);
    if (known !== undefined) return known;
    const seen = new Set<string>();
    const stack = [start];
    let result = false;
    while (stack.length && !result) {
      const type = this.packages.resolveType(stack.pop()!);
      if (ginType.has(type)) result = true;
      else if (!seen.has(type)) {
        seen.add(type);
        for (const ref of this.packages.typeRefs.get(type) ?? []) stack.push(ref);
      }
    }
    this.reachMemo.set(start, result);
    return result;
  }

  // A struct field whose declared type holds a router (see holds) or a type expression that names one directly.
  private fieldHolds(type: string, name: string, seen = new Set<string>()): boolean {
    if (seen.has(type)) return false;
    if (seen.size > maxTypeDepth) return true;
    seen.add(type);
    const struct = this.structs.get(type);
    if (!struct) return false;
    const member = struct.fields.find(member => member.names.includes(name));
    if (member) return this.typeNodeHolds(struct.file, member.type);
    return struct.fields.some(member => member.embedded &&
      this.fieldHolds(this.packages.resolveType(this.packages.typeKey(struct.file, member.type)), name, seen));
  }

  private typeNodeHolds(file: GoFile, node: Node): boolean {
    const stack = [node];
    while (stack.length) {
      const current = stack.pop()!;
      if (current.type === 'qualified_type' || current.type === 'type_identifier') {
        const pkg = current.type === 'qualified_type' ? field(current, 'package')?.text : undefined;
        if (pkg && file.imports.get(pkg)?.startsWith(ginModule)) {
          if (ginRouterMembers.has(field(current, 'name')?.text ?? '')) return true;
        } else if (this.holds(this.packages.typeKey(file, current))) return true;
        continue;
      }
      stack.push(...children(current));
    }
    return false;
  }

  // Whether any module struct declares a field of this name that holds a router.
  private routerField(name: string) {
    if (!this.routerFields) {
      this.routerFields = new Set();
      for (const struct of this.structs.values()) {
        for (const member of struct.fields) {
          if (!member.embedded && this.typeNodeHolds(struct.file, member.type)) for (const bound of member.names) this.routerFields.add(bound);
        }
      }
    }
    return this.routerFields.has(name);
  }
}
