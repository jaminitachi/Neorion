import { posix } from 'node:path';
import type { Tree } from 'web-tree-sitter';
import { callee, children, definition, field, keyword, nameOf, positional, position, statements, stringLiteral, type PyModule, type PyNode, unwrap } from '../treesitter/PySyntax';
import type { Site } from '../BackendTypes';

export type Ref = { node: PyNode; scope: Scope };
export type Import = { module: string; member?: string; load?: string };
export type Scope = {
  key: string;
  module: PyModule;
  parent?: Scope;
  imports: Map<string, Import>;
  locals: Map<string, Ref | null>;
  args?: Map<string, Ref | null>;
};
export type Value = Ref | { external: string } | { module: Scope };
export const ref = (scope: Scope, node: PyNode): Ref => ({ scope, node });
export const site = ({ scope, node }: Ref): Site => ({ file: scope.module.file, line: position(node) });
export const identity = ({ scope, node }: Ref) => `${scope.key}:${node.startIndex}`;

export function moduleLocations(fromFile: string, imported: string): string[] {
  const relative = /^(\.+)(.*)$/.exec(imported);
  const suffix = (relative?.[2] ?? imported).replace(/\./g, '/');
  if (relative) {
    let base = posix.dirname(fromFile);
    for (let level = 1; level < relative[1].length; level++) base = posix.dirname(base);
    return [posix.join(base, suffix)];
  }
  return [...new Set([suffix, 'src/' + suffix, 'backend/' + suffix, posix.join(posix.dirname(fromFile), suffix)])];
}

export function moduleFileAt(hasFile: (file: string) => boolean, path: string): string | undefined {
  return hasFile(path + '.py') ? path + '.py' : hasFile(posix.join(path, '__init__.py')) ? posix.join(path, '__init__.py') : undefined;
}

export function importDependencies(fromFile: string, imports: Iterable<Import>, hasFile: (file: string) => boolean): string[] {
  const dependencies = new Set<string>();
  for (const { module, member, load } of imports) {
    for (const path of moduleLocations(fromFile, load ?? module)) {
      const parts = path.split('/');
      for (let n = 1; n < parts.length; n++) {
        const pkg = parts[n - 1] !== '.' && parts[n - 1] !== '..' ? parts.slice(0, n).join('/') + '/__init__.py' : '';
        if (pkg && hasFile(pkg)) dependencies.add(pkg);
      }
      const base = moduleFileAt(hasFile, path), child = member ? moduleFileAt(hasFile, posix.join(path, member)) : undefined;
      if (base) dependencies.add(base);
      if (child) dependencies.add(child);
      if (base || child) break;
    }
  }
  return [...dependencies];
}

const containers = /^(?:import_(?:from_)?statement|expression_statement|block|decorated_definition|function_definition|class_definition|if_statement|elif_clause|else_clause|try_statement|except_clause|finally_clause|with_statement|for_statement|while_statement|match_statement|case_clause)$/;

export function statementImports(node: PyNode): Import[] {
  return boundImports(node).map(entry => entry.import);
}

/** Every import binding a module makes anywhere: at top level, under a condition or try, or inside a function body
 * (a lazy import), each with the name it binds where it runs. */
export function importBindings(tree: Tree): { name: string; import: Import }[] {
  return tree.rootNode.descendantsOfType(['import_statement', 'import_from_statement']).flatMap(node => node ? boundImports(node) : []);
}

// Each import of a statement with the name it binds in the importing scope.
function boundImports(node: PyNode): { name: string; import: Import }[] {
  const from = field(node, 'module_name');
  const imports: { name: string; import: Import }[] = [];
  for (const entry of children(node).filter(entry => !from || entry.id !== from.id)) {
    if (entry.type === 'wildcard_import') { if (from) imports.push({ name: '*', import: { module: from.text } }); continue; }
    const name = field(entry, 'name')?.text ?? entry.text, alias = field(entry, 'alias')?.text;
    imports.push({ name: alias ?? (from ? name : name.split('.')[0]),
      import: from ? { module: from.text, member: name } : { module: alias ? name : name.split('.')[0], load: name } });
  }
  return imports;
}

// The name a decorator or call target is looked up by (`a` for `a`, `a.b`, `a.b(...)`, `a(...).b`).
function rootName(node: PyNode | undefined): string | undefined {
  for (let depth = 0; node && depth < 16; depth++) {
    if (node.type === 'identifier') return node.text;
    node = node.type === 'call' ? callee(node) : node.type === 'attribute' ? field(node, 'object') : undefined;
  }
}

// Collects every import statement and in-code uvicorn.run("mod:attr") target across a single parsed module without a
// project-wide AST walk, including imports nested in functions, conditionals and try blocks (excluding TYPE_CHECKING).
// decorated: imports of names a function decorator is looked up by; forwarded: imports of names a function returns a
// call of (`return helper(fn, ...)`), the helpers a decorator may hand the endpoint to.
export function treeImports(tree: Tree): { imports: Import[]; launches: string[]; decorated: Import[]; forwarded: Import[] } {
  const imports: { name: string; import: Import }[] = [], launches: string[] = [], stack: PyNode[] = [tree.rootNode];
  const decoratorNames = new Set<string>(), returnedCalls = new Set<string>();
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === 'import_statement' || node.type === 'import_from_statement') {
      imports.push(...boundImports(node));
    } else if (node.type === 'return_statement') {
      const value = unwrap(children(node)[0]);
      const name = value?.type === 'call' ? rootName(callee(value)) : undefined;
      if (name) returnedCalls.add(name);
    } else if (node.type === 'expression_statement') {
      const call = children(node)[0], fn = call?.type === 'call' ? callee(call)?.text : undefined;
      const target = fn === 'uvicorn.run' || fn === 'run' ? stringLiteral(positional(call!) ?? keyword(call!, 'app')) : undefined;
      const match = target && /^([\w.]+):(\w+)$/.exec(target);
      if (match) launches.push(match[1]);
    } else if (node.type === 'if_statement' && /^(?:\w+\.)?TYPE_CHECKING$/.test(unwrap(field(node, 'condition'))?.text ?? '')) {
      for (const child of children(node).reverse()) if (/^(?:elif|else)_clause$/.test(child.type)) stack.push(child);
    } else {
      if (node.type === 'decorated_definition') {
        for (const decorator of children(node)) if (decorator.type === 'decorator') {
          const name = rootName(children(decorator)[0]);
          if (name) decoratorNames.add(name);
        }
      }
      for (const child of children(node).reverse()) if (containers.test(child.type) || child.type === 'return_statement') stack.push(child);
    }
  }
  const named = (names: Set<string>) => imports.filter(entry => names.has(entry.name) || entry.name === '*' && names.size).map(entry => entry.import);
  return { imports: imports.map(entry => entry.import), launches, decorated: named(decoratorNames), forwarded: named(returnedCalls) };
}

// The names walrus expressions in a statement bind (not inside a nested function, class or lambda).
function* walruses(node: PyNode): Generator<string> {
  for (const child of children(node)) {
    if (/^(?:function_definition|class_definition|decorated_definition|lambda)$/.test(child.type)) continue;
    if (child.type === 'named_expression') {
      const name = field(child, 'name')?.text;
      if (name) yield name;
    }
    yield* walruses(child);
  }
}

export class PyModules {
  readonly modules = new Map<string, Scope>();

  constructor(files: PyModule[]) {
    for (const module of files) {
      this.modules.set(module.file, this.scope(module, module.tree.rootNode, module.file));
    }
  }

  scope(module: PyModule, body: PyNode, key: string, parent?: Scope, args?: Map<string, Ref | null>): Scope {
    const scope: Scope = { key, module, parent, args, locals: new Map(), imports: new Map() };
    const mutate = (node: PyNode | undefined, seen = new Set<string>()) => {
      if (!node || node.type !== 'identifier' || seen.has(node.text)) return;
      const value = scope.locals.get(node.text);
      if (!value) return;
      if (value.node.type === 'identifier') mutate(value.node, seen.add(node.text));
      else if (['list', 'tuple', 'dictionary', 'set'].includes(value.node.type)) scope.locals.set(node.text, null);
    };
    const bind = (name: string, value: Ref | null) => {
      if (name) scope.locals.set(name, scope.locals.has(name) || scope.imports.has(name) ? null : value);
    };
    const collect = (container: PyNode, conditional = false) => {
      for (const statement of statements(container)) {
        const node = definition(statement);
        // A walrus anywhere in a statement (outside nested definitions) rebinds its name here.
        if (!['function_definition', 'class_definition'].includes(node.type)) for (const name of walruses(node)) bind(name, null);
        if (['function_definition', 'class_definition'].includes(node.type)) {
          bind(nameOf(node), conditional ? null : ref(scope, node));
        } else if (node.type === 'expression_statement') {
          const assign = children(node)[0];
          if (assign?.type === 'call') {
            const fn = callee(assign);
            const method = field(fn, 'attribute')?.text;
            if (method && /^(?:append|clear|extend|insert|pop|remove|reverse|sort|update|setdefault|add|discard|popitem)$/.test(method)) {
              mutate(field(fn, 'object'));
            }
          }
          if (!['assignment', 'augmented_assignment'].includes(assign?.type)) continue;
          // Every target of a chained assignment (`a = b = value`), of a tuple target (`a, b = ...`) or of an
          // augmented one has no single value expression; only a lone `name = value` binds one.
          const targets: PyNode[] = [];
          let right: PyNode | undefined = assign;
          do { targets.push(field(right, 'left')!); right = field(right, 'right'); } while (assign.type === 'assignment' && right?.type === 'assignment');
          const single = !conditional && assign.type === 'assignment' && targets.length === 1 && targets[0]?.type === 'identifier' && right;
          for (const left of targets) {
            if (left?.type === 'identifier') bind(left.text, single ? ref(scope, right!) : null);
            else if (left?.type === 'subscript') mutate(field(left, 'value'));
            else if (left && /^(?:pattern_list|tuple_pattern|list_pattern)$/.test(left.type)) for (const part of children(left)) {
              if (part.type === 'identifier') bind(part.text, null);
              else if (part.type === 'subscript') mutate(field(part, 'value'));
            }
          }
        } else if (node.type === 'type_alias_statement') {
          // `type X = ...` (PEP 695) binds X to a TypeAliasType: the statement itself stands for that value, so
          // readers can tell it from a plain assignment of the aliased expression.
          const left = unwrap(field(node, 'left'));
          const name = left?.type === 'generic_type' ? children(left).find(child => child.type === 'identifier') : left;
          if (name?.type === 'identifier') bind(name.text, conditional ? null : ref(scope, node));
        } else if (/^import_(?:from_)?statement$/.test(node.type)) {
          const from = field(node, 'module_name');
          for (const entry of children(node).filter(entry => !from || entry.id !== from.id)) {
            const name = field(entry, 'name')?.text ?? entry.text;
            const alias = field(entry, 'alias')?.text ?? (from ? name : name.split('.')[0]);
            if (conditional || scope.imports.has(alias) || scope.locals.has(alias)) bind(alias, null);
            else scope.imports.set(alias, from ? { module: from.text, member: name } :
              { module: field(entry, 'alias') ? name : name.split('.')[0], load: name });
          }
        } else {
          // A loop target is rebound by every iteration: its value after the loop is not a single expression.
          if (node.type === 'for_statement') {
            const left = field(node, 'left');
            for (const target of left?.type === 'identifier' ? [left] : children(left)) {
              if (target.type === 'identifier') bind(target.text, null);
            }
          }
          for (const group of children(node)) {
            if (group.type === 'block') collect(group, true);
            else for (const block of children(group).filter(child => child.type === 'block')) collect(block, true);
          }
        }
      }
    };
    collect(body);
    return scope;
  }

  private moduleAt(path: string) {
    const file = moduleFileAt(file => this.modules.has(file), path);
    return file ? this.modules.get(file) : undefined;
  }

  private imported(scope: Scope, { module, member }: Import, seen: Set<string>): Value | undefined {
    for (const path of moduleLocations(scope.module.file, module)) {
      const local = this.moduleAt(path);
      if (local && !member) return { module: local };
      const submodule = member && this.moduleAt(posix.join(path, member));
      // `from . import name` inside a package __init__ returns the package attribute when the initializer already bound
      // it, else the submodule. With both present the answer depends on statement order, so it stays unresolved.
      if (member && local?.module === scope.module && local.locals.has(member)) return submodule ? undefined : this.lookup(local, member, seen);
      if (member && local && local.module !== scope.module && (local.locals.has(member) || local.imports.has(member))) return this.lookup(local, member, seen);
      if (submodule) return { module: submodule };
    }
    if (!module.startsWith('.')) return { external: member ? `${module}.${member}` : module };
  }

  launchTarget(scope: Scope, target: string): Ref | undefined {
    const match = /^([\w.]+):(\w+)$/.exec(target);
    const mod = match && moduleLocations(scope.module.file, match[1]).map(p => this.moduleAt(p)).find(Boolean);
    return mod ? this.assignedAt(mod, match[2]) : undefined;
  }

  // Use the identifier at its binding site so repeated assignments remain visible to registration.
  private assignedAt(module: Scope, name: string) {
    for (const statement of statements(module.module.tree.rootNode).reverse()) {
      if (statement.type !== 'expression_statement') continue;
      const left = field(children(statement)[0], 'left');
      if (left?.type === 'identifier' && left.text === name) return ref(module, left);
    }
  }

  // The module a launch command outside Python names (`uvicorn pkg.app:app`), looked up from the directories it may
  // run in: the project root, the launch file's directory and the src/ and backend/ layouts. The working directory is
  // not known for certain (a Dockerfile may copy a subdirectory into it, a script may `cd`), so the module must be the
  // only one in the project at that relative path; with `anywhere` (a directory change that is not followed) that
  // only module is taken wherever it is.
  commandModule(dotted: string, bases: string[], anywhere = false): Scope | undefined {
    if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(dotted)) return;
    const suffix = dotted.replace(/\./g, '/');
    const only = this.onlyModule([suffix + '.py', suffix + '/__init__.py']);
    if (!only || anywhere) return only;
    const found = new Set([...bases, 'src', 'backend'].map(base => this.moduleAt(posix.join(base, suffix))).filter(Boolean));
    return found.size === 1 && found.has(only) ? only : undefined;
  }

  // The single indexed module at one of these relative paths under any directory of the project.
  onlyModule(paths: string[]): Scope | undefined {
    const found = new Set<Scope>();
    for (const [file, scope] of this.modules) {
      if (paths.some(path => file === path || file.endsWith('/' + path))) found.add(scope);
    }
    return found.size === 1 ? [...found][0] : undefined;
  }

  // The module-level object a launch command serves (`module:attr`): its last top-level assignment, else a name the
  // module imports (`from .main import app` in a package __init__). Any other binding (conditional, a function, a
  // loop target) is unresolved.
  commandBinding(module: Scope, name: string): Ref | undefined {
    if (module.locals.has(name)) return module.locals.get(name) ? this.assignedAt(module, name) : undefined;
    if (!module.imports.has(name)) return;
    const value = this.lookup(module, name, new Set());
    return value && 'node' in value ? value : undefined;
  }

  // A module-level function a launch command calls to build the app (`uvicorn --factory`, `gunicorn 'pkg:create()'`).
  commandFunction(module: Scope, name: string): Ref | undefined {
    const value = module.locals.has(name) ? module.locals.get(name) : this.lookup(module, name, new Set());
    return value && 'node' in value && value.node.type === 'function_definition' ? value : undefined;
  }

  private lookup(scope: Scope, name: string, seen: Set<string>): Value | undefined {
    const key = `${scope.key}/${name}`;
    if (seen.has(key) || seen.size >= 24) return;
    const path = new Set(seen).add(key);
    if (scope.args?.has(name) || scope.locals.has(name)) {
      // A parameter the body also assigns holds its argument only until then: no single value.
      if (scope.args?.has(name) && scope.locals.has(name)) return;
      const value = scope.args?.has(name) ? scope.args.get(name) : scope.locals.get(name);
      return value ? this.resolve(value, path) : undefined;
    }
    const imported = scope.imports.get(name);
    if (imported) return this.imported(scope, imported, path);
    if (scope.parent) return this.lookup(scope.parent, name, path);
  }

  resolve(value: Ref | undefined, seen = new Set<string>()): Value | undefined {
    if (!value) return;
    const { scope } = value;
    const node = unwrap(value.node);
    if (!node) return;
    if (node.type === 'identifier') return this.lookup(scope, node.text, seen);
    if (node.type === 'attribute') {
      const object = field(node, 'object');
      const name = field(node, 'attribute')?.text;
      if (!object || !name) return;
      const receiver = this.resolve(ref(scope, object), seen);
      if (receiver && 'external' in receiver) {
        const external = receiver.external + '.' + name;
        const local = moduleLocations(scope.module.file, external).map(path => this.moduleAt(path)).find(Boolean);
        return local ? { module: local } : { external };
      }
      if (receiver && 'module' in receiver) {
        const mod = receiver.module;
        if (mod.locals.has(name) || mod.imports.has(name)) return this.lookup(mod, name, seen);
        const child = mod.module.file.endsWith('/__init__.py') && this.moduleAt(posix.join(posix.dirname(mod.module.file), name));
        if (child) return { module: child };
      }
    }
    return ref(scope, node);
  }

  local(value: Ref | undefined) {
    const resolved = this.resolve(value);
    return resolved && 'node' in resolved ? resolved : undefined;
  }

  external(value: Ref | undefined) {
    const resolved = this.resolve(value);
    return resolved && 'external' in resolved ? resolved.external : undefined;
  }

  constructorName(value: Ref) {
    const fn = callee(value.node);
    return this.external(fn && ref(value.scope, fn));
  }
}
