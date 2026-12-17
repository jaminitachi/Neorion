import type { Node } from 'web-tree-sitter';
import type { BackendIssue, Site } from '../BackendTypes';
import { ginModule } from '../../BackendProbe';
import { children, field, goString } from '../treesitter/GoSyntax';
import { constrained, type GoFile, type GoPackages } from './GoPackages';

// A Gin engine a required module builds and hands out through a getter (`lib.GetEngine()` returning a package-level
// `var r *gin.Engine`, possibly through one-line forwarders), read from that module's source (GoPackages.dependency).
// `entries`: the handlers the library's constructor adds, in order: gin.Default()'s Logger and Recovery, then each
// argument of each `r.Use(...)` (or `r.Use(a).Use(b)`) after `r = gin.New()` / `r = gin.Default()` (`cond` when the
// Use call is in a branch or after a return the constructor may take). Nothing else of the library is read: its
// NoRoute/NoMethod handlers and other calls add no layer; anything else touching the engine (routes the library
// registers on it, passing it on, writing its handler list, another function of the module using the variable or
// calling a getter of it) is an issue.
// `runtime`: the name runtime.FuncForPC gives the handler, when known (see runtimeName).
// `holder`: `<package>#<variable>`, the same engine whichever getter handed it out.
export type SeedEntry = Site & { name: string; call?: string; via: string; runtime?: string; cond: boolean };
export type LibraryEngine = { entries: SeedEntry[]; server: Site; note: string; issues: BackendIssue[]; module: string; holder: string };

type Found = { file: GoFile; node: Node };
const maxHops = 4;
// Engine methods that add no handler to the chain of the routes the app registers: serving, settings and its 404/405
// handlers (never a layer). Routes the library registers are not read: they are an issue (an app route may answer
// instead, or be shadowed).
const passive = /^(?:NoRoute|NoMethod|SetTrustedProxies|SetHTMLTemplate|LoadHTML\w+|SetFuncMap|Delims|Routes|Run\w*|Handler|ServeHTTP|HandleContext)$/;
const statementsOf = (block?: Node | null) => {
  const inner = children(block);
  return inner.length === 1 && inner[0].type === 'statement_list' ? children(inner[0]) : inner;
};

// The package-level `var r *gin.Engine` a getter of a required module hands out (through one-line forwarders), with the
// getters met on the way and their display chain. Undefined when the getter is not of that shape or its source is absent.
export function engineHolder(packages: GoPackages, pkg: string, getter: string) {
  const chain: string[] = [];
  const getters: { pkg: string; name: string }[] = [];
  let target: { pkg: string; name: string } | undefined = { pkg, name: getter };
  let holder: { pkg: string; name: string } | undefined;
  for (let hop = 0; target && hop < maxHops && !holder; hop++) {
    // A function returning *gin.Engine is in a file importing Gin: other packages are not parsed.
    if (!packages.dependencyMentions(target.pkg, `"${ginModule}"`)) return;
    const fn = packageFunction(packages, target.pkg, target.name);
    const statements = fn && statementsOf(field(fn.node, 'body'));
    if (!fn || statements?.length !== 1 || statements[0].type !== 'return_statement') return;
    const values = children(children(statements[0])[0]);
    if (values.length !== 1) return;
    chain.push(`${fn.file.packageName}.${target.name}()`);
    getters.push(target);
    const value = values[0];
    if (value.type === 'identifier') holder = { pkg: target.pkg, name: value.text };
    else if (value.type === 'call_expression' && !children(field(value, 'arguments')).length) {
      const callee = field(value, 'function')!;
      if (callee.type === 'identifier') target = { pkg: target.pkg, name: callee.text };
      else if (callee.type === 'selector_expression' && field(callee, 'operand')?.type === 'identifier' &&
        fn.file.imports.has(field(callee, 'operand')!.text)) {
        target = { pkg: fn.file.imports.get(field(callee, 'operand')!.text)!, name: field(callee, 'field')!.text };
      } else return;
    } else return;
  }
  if (!holder) return;
  const dependency = packages.dependency(holder.pkg)!;
  // The variable: `var r *gin.Engine`, declared once, without a value.
  const specs = dependency.files.flatMap(file => children(file.tree.rootNode).filter(node => node.type === 'var_declaration')
    .flatMap(node => children(node)).flatMap(node => node.type === 'var_spec_list' ? children(node) : [node])
    .filter(spec => children(spec).some(name => name.type === 'identifier' && name.text === holder!.name)).map(spec => ({ file, spec })));
  if (specs.length !== 1 || field(specs[0].spec, 'value') || !enginePointer(specs[0].file, field(specs[0].spec, 'type'))) return;
  return { chain, getters, holder, dependency };
}

// `called(pkg, name)`: whether the app's entry path calls that package function (the constructor it must run).
export function libraryEngine(packages: GoPackages, pkg: string, getter: string,
  called: (pkg: string, name: string) => boolean): LibraryEngine | undefined {
  const found = engineHolder(packages, pkg, getter);
  if (!found) return;
  const { chain, getters, holder, dependency } = found;
  const variable = holder.name;
  // Every function of the package that names the variable: constructors assign it from gin.New()/gin.Default().
  type Use = { file: GoFile; fn: Node; nodes: Node[] };
  const uses: Use[] = [];
  for (const file of dependency.files) {
    for (const fn of children(file.tree.rootNode).filter(node => node.type === 'function_declaration' || node.type === 'method_declaration')) {
      const nodes = identifiers(fn, variable);
      if (nodes.length) uses.push({ file, fn, nodes });
    }
  }
  const constructions = (use: Use) => use.nodes.filter(node => {
    const statement = node.parent?.parent;
    const right = statement?.type === 'assignment_statement' && field(statement, 'operator')?.text === '=' ? children(field(statement, 'right')) : [];
    return right.length === 1 && !!node.parent && field(statement, 'left')?.equals(node.parent) && children(node.parent).length === 1 &&
      constructor(use.file, right[0]);
  });
  const candidates = uses.filter(use => use.fn.type === 'function_declaration' && constructions(use).length &&
    called(holder!.pkg, field(use.fn, 'name')!.text));
  if (candidates.length !== 1) return;
  const chosen = candidates[0];
  const [assigned, ...again] = constructions(chosen);
  const assignment = assigned.parent!.parent!;
  const body = field(chosen.fn, 'body');
  if (again.length || !statementsOf(body).some(statement => statement.equals(assignment))) return;
  const display = (file: GoFile, node: Node) => ({ file: file.path, line: node.startPosition.row + 1 });
  const issues: BackendIssue[] = [];
  const unresolved = (file: GoFile, node: Node, what: string) =>
    issues.push({ ...display(file, node), reason: `library engine setup unresolved: ${what}` });
  if (constrained(chosen.file)) unresolved(chosen.file, assignment, `${field(chosen.fn, 'name')!.text} is in a build-constrained file`);
  const right = children(field(assignment, 'right'))[0];
  const creation = field(right, 'function')!;
  const constructorName = field(creation, 'field')!.text;
  const entries: SeedEntry[] = [];
  if (constructorName === 'Default') {
    for (const name of ['Logger', 'Recovery']) {
      entries.push({ ...display(chosen.file, right), name: `gin.${name}`, call: '()', via: 'gin.Default()', runtime: ginRuntime(name), cond: false });
    }
  }
  // Returns of the constructor after the construction (outside function literals): a Use after one may not run.
  const returns: Node[] = [];
  for (const stack = [body!]; stack.length;) {
    const node = stack.pop()!;
    if (node.type === 'func_literal') continue;
    if (node.type === 'return_statement' && node.startIndex > assignment.endIndex) returns.push(node);
    stack.push(...children(node));
  }
  // Every other mention of the variable after the construction, in source order.
  for (const node of chosen.nodes.filter(node => node.startIndex > assignment.endIndex)) {
    let selector = node.parent;
    let call = selector?.parent;
    let method = selector?.type === 'selector_expression' && field(selector, 'operand')?.equals(node) ? field(selector, 'field')?.text : undefined;
    if (!method || call?.type !== 'call_expression' || !field(call, 'function')?.equals(selector!) || insideLiteral(call, chosen.fn)) {
      unresolved(chosen.file, node.parent ?? node, text(node.parent ?? node));
      continue;
    }
    // `r.Use(a).Use(b)`: Use returns the engine's router.
    while (method === 'Use') {
      const cond = branched(call!, chosen.fn) || returns.some(ret => ret.startIndex < call!.startIndex);
      for (const arg of children(field(call!, 'arguments'))) {
        if (arg.type === 'variadic_argument') {
          unresolved(chosen.file, arg, `${text(arg)} spread into ${text(selector!)}`);
          continue;
        }
        const callee = arg.type === 'call_expression' ? field(arg, 'function') : undefined;
        entries.push({ ...display(chosen.file, call!), name: text(callee ?? arg), call: callee ? text(field(arg, 'arguments')!) : undefined,
          via: text(selector!), runtime: runtimeName(packages, chosen.file, arg), cond });
      }
      const outer: Node | null = call!.parent;
      if (outer?.type !== 'selector_expression') {
        method = undefined;
        break;
      }
      selector = outer;
      call = outer.parent;
      method = field(outer, 'field')?.text;
      if (call?.type !== 'call_expression' || !field(call, 'function')?.equals(outer)) {
        unresolved(chosen.file, outer, text(outer));
        method = undefined;
      }
    }
    if (method && !passive.test(method)) unresolved(chosen.file, call!, text(call!));
  }
  // Other functions of the package that may change the engine; `return r` getters only hand it out, and each of them is
  // a getter whose callers elsewhere in the module are looked at (see moduleUses).
  for (const use of uses) {
    if (use === chosen) continue;
    for (const node of use.nodes) {
      const statement = node.parent?.parent;
      if (node.parent?.type === 'expression_list' && statement?.type === 'return_statement' && use.fn.type === 'function_declaration' &&
        !insideLiteral(statement, use.fn)) {
        const name = field(use.fn, 'name')!.text;
        if (!getters.some(getter => getter.pkg === holder!.pkg && getter.name === name)) getters.push({ pkg: holder!.pkg, name });
        continue;
      }
      if (constructions(use).includes(node)) continue;
      unresolved(use.file, node.parent ?? node, `${field(use.fn, 'name')?.text} uses the engine`);
      break;
    }
  }
  moduleUses(packages, holder, getters, unresolved);
  const server = display(chosen.file, right);
  const source = packages.dependency(holder.pkg)!.source;
  const packageName = chosen.file.packageName;
  const note = `# engine: ${chain.join(' > ')} > gin.${constructorName}() in ${packageName}.${field(chosen.fn, 'name')!.text} ` +
    `(${server.file}:${server.line}; dependency source)`;
  return { entries, server, note, issues, module: source.module, holder: `${holder.pkg}#${holder.name}` };
}

// Other code of the library's module reaching the engine: a call of a getter of it (those of the chain, and any one-line
// forwarder `func F() *gin.Engine { return G() }` to one of those, found in turn) or, when exported, a use of the
// variable from another package. Such code may add handlers or routes the analysis does not read: each is an issue.
// The forwarders themselves only hand the engine out. Every package of the module is looked at, but only those naming
// a getter or the variable are parsed. A module too large to look at is an issue.
function moduleUses(packages: GoPackages, holder: { pkg: string; name: string }, getters: { pkg: string; name: string }[],
  unresolved: (file: GoFile, node: Node, what: string) => void) {
  const all = packages.modulePackages(holder.pkg);
  if (!all) {
    const file = packages.dependency(holder.pkg)!.files[0];
    unresolved(file, file.tree.rootNode, `module of ${holder.pkg} not fully read`);
    return;
  }
  const exported = /^[A-Z]/.test(holder.name);
  const engine = new Set(getters.map(({ pkg, name }) => `${pkg}#${name}`));
  const forwarders = new Set<string>();
  const reported = new Set<string>();
  for (let size = -1; size !== engine.size;) {
    size = engine.size;
    const names = new Set([...engine].map(key => key.slice(key.indexOf('#') + 1)));
    if (exported) names.add(holder.name);
    const pattern = new RegExp(`\\b(?:${[...names].join('|')})\\b`);
    for (const { path, text: source } of all) {
      if (!pattern.test(source)) continue;
      for (const file of packages.dependency(path)?.files ?? []) {
        for (const fn of children(file.tree.rootNode).filter(node => node.type === 'function_declaration' || node.type === 'method_declaration')) {
          const key = `${path}#${field(fn, 'name')?.text}`;
          for (const node of mentions(fn, names)) {
            const { target, call } = resolveMention(file, node);
            const isVariable = target === `${holder.pkg}#${holder.name}` && target.slice(0, target.indexOf('#')) !== path;
            if (!isVariable && (!target || !engine.has(target))) continue;
            if (!isVariable && call && forwarder(fn, call) && fn.type === 'function_declaration') {
              if (!engine.has(key)) forwarders.add(key);
              continue;
            }
            if (reported.has(key)) continue;
            reported.add(key);
            unresolved(file, node, `${field(fn, 'name')?.text} uses the engine`);
          }
        }
      }
    }
    for (const key of forwarders) engine.add(key);
  }
}

// Identifiers with one of the names in a function body (a call's function or a selector's field).
function mentions(fn: Node, names: Set<string>) {
  const found: Node[] = [];
  const stack = [field(fn, 'body')];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if ((node.type === 'identifier' || node.type === 'field_identifier') && names.has(node.text)) found.push(node);
    stack.push(...children(node));
  }
  return found;
}

// The package symbol an identifier names (`<import path>#<name>`): a bare identifier of the file's package, or the
// field of `alias.Name` for an imported package; `call` is the call it is the function of, if any.
function resolveMention(file: GoFile, node: Node): { target?: string; call?: Node } {
  let target: string | undefined;
  let callee = node;
  if (node.type === 'identifier' && !(node.parent?.type === 'selector_expression' && field(node.parent, 'operand')?.equals(node))) {
    target = `${file.pkg}#${node.text}`;
  } else if (node.type === 'field_identifier' && node.parent?.type === 'selector_expression' && field(node.parent, 'field')?.equals(node)) {
    const operand = field(node.parent, 'operand');
    const path = operand?.type === 'identifier' ? file.imports.get(operand.text) : undefined;
    if (path) target = `${path}#${node.text}`;
    callee = node.parent;
  }
  const call = callee.parent?.type === 'call_expression' && field(callee.parent, 'function')?.equals(callee) ? callee.parent : undefined;
  return { target, call };
}

// `func F() <result> { return <call>() }`: the function only hands out what the call returns.
function forwarder(fn: Node, call: Node) {
  const statements = statementsOf(field(fn, 'body'));
  const values = statements.length === 1 && statements[0].type === 'return_statement' ? children(children(statements[0])[0]) : [];
  return !children(field(fn, 'parameters')).length && !children(field(call, 'arguments')).length && values.length === 1 && values[0].equals(call);
}

function packageFunction(packages: GoPackages, pkg: string, name: string): Found | undefined {
  const found = packages.dependency(pkg)?.files.flatMap(file => children(file.tree.rootNode)
    .filter(node => node.type === 'function_declaration' && field(node, 'name')?.text === name).map(node => ({ file, node }))) ?? [];
  return found.length === 1 && !field(found[0].node, 'type_parameters') ? found[0] : undefined;
}

const text = (node: Node) => node.text.replace(/\s*\r?\n\s*/g, ' ');
const ginAlias = (file: GoFile, name?: string) => !!name && file.imports.get(name) === ginModule;

function enginePointer(file: GoFile, type?: Node | null) {
  const inner = type?.type === 'pointer_type' ? children(type)[0] : undefined;
  return inner?.type === 'qualified_type' && ginAlias(file, field(inner, 'package')?.text) && field(inner, 'name')?.text === 'Engine';
}

// `gin.New()` or `gin.Default()` without options.
function constructor(file: GoFile, node: Node) {
  const callee = node.type === 'call_expression' ? field(node, 'function') : undefined;
  return callee?.type === 'selector_expression' && ginAlias(file, field(callee, 'operand')?.text) &&
    /^(?:New|Default)$/.test(field(callee, 'field')?.text ?? '') && !children(field(node, 'arguments')).length;
}

// Identifiers naming a package-level variable inside a function (field names and selectors excluded): not those a
// declaration of the same name in an enclosing scope shadows (`if r := recover(); r != nil` in a closure), nor the
// names such declarations bind.
function identifiers(fn: Node, name: string) {
  const found: Node[] = [];
  const stack = [fn];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === 'identifier' && node.text === name && !(node.parent?.type === 'selector_expression' && field(node.parent, 'field')?.equals(node)) &&
      !local(node, fn)) {
      found.push(node);
    }
    stack.push(...children(node));
  }
  return found.sort((a, b) => a.startIndex - b.startIndex);
}

// Whether an identifier inside a function names a local: it is bound by a declaration (a parameter, receiver, result,
// `:=`, var, const, range or receive with `:=`, type switch alias), or one of an enclosing scope declares the name
// ahead of it (Go scopes: a declaration is visible from the end of its statement to the end of its block; parameters,
// if/for/switch initializers and type switch aliases in the whole statement).
function local(node: Node, fn: Node) {
  const name = node.text;
  for (let ancestor = node.parent, depth = 0; ancestor && depth < 3; ancestor = ancestor.parent, depth++) {
    if (bound(ancestor).some(binding => binding.equals(node))) return true;
  }
  for (let child = node, current = node.parent; current; child = current, current = current.parent) {
    if (current.type === 'type_switch_statement' && !field(current, 'alias')?.equals(child) && !field(current, 'value')?.equals(child) &&
      children(field(current, 'alias')).some(alias => alias.text === name)) return true;
    for (const sibling of children(current)) {
      if (sibling.startIndex >= child.startIndex) break;
      if (bound(sibling).some(binding => binding.text === name)) return true;
    }
    if (current.equals(fn)) break;
  }
  return false;
}

// The identifiers a declaration binds.
function bound(node: Node): Node[] {
  const defines = () => node.children.some(token => token.type === ':=');
  switch (node.type) {
    case 'short_var_declaration': return children(field(node, 'left'));
    case 'range_clause': case 'receive_statement': return defines() ? children(field(node, 'left')) : [];
    case 'var_spec': case 'const_spec': return node.childrenForFieldName('name').filter(name => !!name);
    case 'var_declaration': case 'const_declaration': case 'var_spec_list': return children(node).flatMap(bound);
    case 'parameter_list': return children(node).flatMap(param => param.childrenForFieldName('name').filter(name => !!name));
    case 'for_clause': return field(node, 'initializer') ? bound(field(node, 'initializer')!) : [];
    default: return [];
  }
}

function insideLiteral(node: Node, fn: Node) {
  for (let current = node.parent; current && !current.equals(fn); current = current.parent) if (current.type === 'func_literal') return true;
  return false;
}

// Whether code between a function and a node inside it may skip the node (as GroupFlow's branched).
function branched(node: Node, fn: Node) {
  for (let child = node, current = node.parent; current && !current.equals(fn); child = current, current = current.parent) {
    if (current.type === 'if_statement' && !field(current, 'condition')?.equals(child) && !field(current, 'initializer')?.equals(child)) return true;
    if (['expression_case', 'default_case', 'type_case', 'communication_case', 'for_statement', 'select_statement', 'go_statement',
      'defer_statement', 'func_literal'].includes(current.type)) return true;
    if (current.type === 'binary_expression' && /^(?:&&|\|\|)$/.test(field(current, 'operator')?.text ?? '') &&
      field(current, 'right')?.equals(child)) return true;
  }
  return false;
}

// The handler Gin's own constructors return (gin v1.x): the closure of LoggerWithConfig or CustomRecoveryWithWriter,
// which every Logger and Recovery variant ends in.
function ginRuntime(name: string) {
  if (/^Logger(?:WithWriter|WithConfig|WithFormatter)?$/.test(name)) return `${ginModule}.LoggerWithConfig.func1`;
  if (/^(?:Recovery(?:WithWriter)?|CustomRecovery(?:WithWriter)?)$/.test(name)) return `${ginModule}.CustomRecoveryWithWriter.func1`;
}

// The name runtime.FuncForPC gives the handler a Use argument evaluates to: a Gin Logger or Recovery, or a call of a
// package function that returns a function literal (`<import path>.<function>.func<n>`, n counting the function's
// literals not nested in another, in source order). Undefined for anything else.
export function runtimeName(packages: GoPackages, file: GoFile, node: Node): string | undefined {
  if (node.type !== 'call_expression') return;
  const callee = field(node, 'function')!;
  let target: Found | undefined;
  let pkg = file.pkg;
  if (callee.type === 'selector_expression' && field(callee, 'operand')?.type === 'identifier') {
    const path = file.imports.get(field(callee, 'operand')!.text);
    if (path === ginModule) return ginRuntime(field(callee, 'field')!.text);
    if (!path) return;
    pkg = path;
    target = packageFunction(packages, path, field(callee, 'field')!.text);
  } else if (callee.type === 'identifier') target = packageFunction(packages, pkg, callee.text);
  if (!target) return;
  const statements = statementsOf(field(target.node, 'body'));
  const last = statements.at(-1);
  const returned = last?.type === 'return_statement' ? children(children(last)[0]) : [];
  if (returned.length !== 1 || returned[0].type !== 'func_literal') return;
  // Earlier returns could hand back something else.
  if (statements.slice(0, -1).some(statement => contains(statement, 'return_statement'))) return;
  const literals: Node[] = [];
  const stack = [field(target.node, 'body')!];
  while (stack.length) {
    const current = stack.shift()!;
    if (current.type === 'func_literal') literals.push(current);
    else stack.unshift(...children(current));
  }
  const position = literals.findIndex(literal => literal.equals(returned[0]));
  return position < 0 ? undefined : `${pkg}.${field(target.node, 'name')!.text}.func${position + 1}`;
}

function contains(node: Node, type: string): boolean {
  if (node.type === type) return true;
  if (node.type === 'func_literal') return false;
  return children(node).some(child => contains(child, type));
}

// A test of a handler's runtime function name, from a condition on that handler: `strings.HasPrefix(name, C)`,
// `strings.HasSuffix`, `strings.Contains`, `name == C`, `name != C`, joined by `!`, `&&` and `||`, where `name` is
// `runtime.FuncForPC(reflect.ValueOf(h).Pointer()).Name()` (or a local holding it or the func) and C a string constant;
// `fn != nil` on that func is always true. A call of a module function taking the handler, whose body only binds such
// locals then returns such a condition, is that condition. Undefined for anything else.
type Test = (name: string) => boolean;
type Scope = { param: string; funcs: Set<string>; names: Set<string>; file: GoFile };
export function nameTest(packages: GoPackages, file: GoFile, condition: Node, handler: string): Test | undefined {
  const test = condition_(packages, condition, { param: handler, funcs: new Set(), names: new Set(), file }, 0);
  return test === 'always' ? () => true : test;
}

function condition_(packages: GoPackages, node: Node, scope: Scope, depth: number): Test | 'always' | undefined {
  const { file } = scope;
  if (node.type === 'parenthesized_expression') {
    const inner = children(node)[0];
    return inner && condition_(packages, inner, scope, depth);
  }
  if (node.type === 'unary_expression' && (field(node, 'operator')?.text ?? node.text[0]) === '!') {
    const inner = field(node, 'operand');
    const test = inner && condition_(packages, inner, scope, depth);
    return test === 'always' || !test ? undefined : name => !test(name);
  }
  if (node.type === 'binary_expression') {
    const operator = field(node, 'operator')?.text;
    const [left, right] = [field(node, 'left')!, field(node, 'right')!];
    if (operator === '&&' || operator === '||') {
      const a = condition_(packages, left, scope, depth), b = condition_(packages, right, scope, depth);
      if (!a || !b) return;
      if (operator === '&&') return a === 'always' ? b : b === 'always' ? a : name => a(name) && b(name);
      return a === 'always' || b === 'always' ? 'always' : name => a(name) || b(name);
    }
    if (operator === '!=' && (right.type === 'nil' && funcValue(left, scope) || left.type === 'nil' && funcValue(right, scope))) return 'always';
    if (operator === '==' || operator === '!=') {
      const [subject, constant] = nameValue(left, scope) ? [left, right] : [right, left];
      const value = nameValue(subject, scope) ? stringConstant(packages, file, constant) : undefined;
      if (value === undefined) return;
      return operator === '==' ? name => name === value : name => name !== value;
    }
    return;
  }
  if (node.type !== 'call_expression') return;
  const callee = field(node, 'function')!;
  const args = children(field(node, 'arguments'));
  if (callee.type === 'selector_expression' && file.imports.get(field(callee, 'operand')?.text ?? '') === 'strings') {
    const method = field(callee, 'field')?.text;
    const value = args.length === 2 && nameValue(args[0], scope) ? stringConstant(packages, file, args[1]) : undefined;
    if (value === undefined) return;
    if (method === 'HasPrefix') return name => name.startsWith(value);
    if (method === 'HasSuffix') return name => name.endsWith(value);
    if (method === 'Contains') return name => name.includes(value);
    return;
  }
  // A predicate function of the module given the handler.
  if (depth > 2 || args.length !== 1 || args[0].type !== 'identifier' || args[0].text !== scope.param) return;
  let pkg = file.pkg, name = callee.text;
  if (callee.type === 'selector_expression' && field(callee, 'operand')?.type === 'identifier') {
    pkg = file.imports.get(field(callee, 'operand')!.text) ?? '';
    name = field(callee, 'field')!.text;
  } else if (callee.type !== 'identifier') return;
  const def = packages.functions.get(`${pkg}#${name}`);
  if (!def || def.node.type !== 'function_declaration' || field(def.node, 'type_parameters')) return;
  const params = children(field(def.node, 'parameters')).flatMap(param => param.type === 'parameter_declaration' ? param.childrenForFieldName('name') : [undefined]);
  if (params.length !== 1 || !params[0]) return;
  const inner: Scope = { param: params[0].text, funcs: new Set(), names: new Set(), file: def.file };
  const statements = statementsOf(field(def.node, 'body'));
  for (const statement of statements.slice(0, -1)) {
    const lefts = statement.type === 'short_var_declaration' ? children(field(statement, 'left')) : [];
    const rights = statement.type === 'short_var_declaration' ? children(field(statement, 'right')) : [];
    if (lefts.length !== 1 || rights.length !== 1 || lefts[0].type !== 'identifier') return;
    if (funcValue(rights[0], inner)) inner.funcs.add(lefts[0].text);
    else if (nameValue(rights[0], inner)) inner.names.add(lefts[0].text);
    else return;
  }
  const last = statements.at(-1);
  const returned = last?.type === 'return_statement' ? children(children(last)[0]) : [];
  return returned.length === 1 ? condition_(packages, returned[0], inner, depth + 1) : undefined;
}

// `runtime.FuncForPC(reflect.ValueOf(h).Pointer())`, or a local holding it.
function funcValue(node: Node, scope: Scope): boolean {
  if (node.type === 'identifier') return scope.funcs.has(node.text);
  const call = (value: Node | undefined, pkg: string | undefined, name: string) => {
    const callee = value?.type === 'call_expression' ? field(value, 'function') : undefined;
    if (callee?.type !== 'selector_expression' || field(callee, 'field')?.text !== name) return;
    const operand = field(callee, 'operand');
    if (pkg !== undefined && (operand?.type !== 'identifier' || scope.file.imports.get(operand.text) !== pkg)) return;
    return { operand, args: children(field(value!, 'arguments')) };
  };
  const forPC = call(node, 'runtime', 'FuncForPC');
  const pointer = forPC?.args.length === 1 ? call(forPC.args[0], undefined, 'Pointer') : undefined;
  const valueOf = pointer && !pointer.args.length ? call(pointer.operand, 'reflect', 'ValueOf') : undefined;
  return valueOf?.args.length === 1 && valueOf.args[0].type === 'identifier' && valueOf.args[0].text === scope.param;
}

// `<func>.Name()`, or a local holding it.
function nameValue(node: Node, scope: Scope): boolean {
  if (node.type === 'identifier') return scope.names.has(node.text);
  const callee = node.type === 'call_expression' ? field(node, 'function') : undefined;
  return callee?.type === 'selector_expression' && field(callee, 'field')?.text === 'Name' && !children(field(node, 'arguments')).length &&
    funcValue(field(callee, 'operand')!, scope);
}

// A string literal, a constant of the module declared once (in its package or an imported one), or a + of those.
function stringConstant(packages: GoPackages, file: GoFile, node: Node): string | undefined {
  if (node.type === 'interpreted_string_literal' || node.type === 'raw_string_literal') return goString(node.text);
  if (node.type === 'parenthesized_expression') {
    const inner = children(node)[0];
    return inner && stringConstant(packages, file, inner);
  }
  if (node.type === 'binary_expression' && field(node, 'operator')?.text === '+') {
    const left = stringConstant(packages, file, field(node, 'left')!), right = stringConstant(packages, file, field(node, 'right')!);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  let key: string | undefined;
  if (node.type === 'identifier') key = `${file.pkg}#${node.text}`;
  else if (node.type === 'selector_expression' && field(node, 'operand')?.type === 'identifier') {
    const path = file.imports.get(field(node, 'operand')!.text);
    if (path) key = `${path}#${field(node, 'field')!.text}`;
  }
  const binding = key && packages.globals.get(key);
  if (!binding || binding.node.type !== 'const_spec' || !binding.value || packages.variant.has(key!)) return;
  return stringConstant(packages, binding.file, binding.value);
}
