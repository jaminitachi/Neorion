import type { BackendLayer, Site } from '../BackendTypes';
import { argumentsOf, callee, callText, children, descendants, field, keyword, nameOf, positional, statements, stringLiteral, unwrap, type PyNode } from '../treesitter/PySyntax';
import { identity, ref, site, type PyModules, type Ref, type Scope } from './PyModules';

export type Dependency = { binding: Ref; scope: BackendLayer['scope']; annotation?: PyNode };
export type Diagnostic = (reason: string, at: Site) => void;

const framework = (name: string) => /^(?:fastapi|starlette)\./.test(name);
const marker = (name: string | undefined) => /^(?:fastapi\.(?:(?:param_functions|params)\.)?Depends|fastapi\.(?:(?:param_functions|params)\.)?Security)$/.test(name ?? '');
const parameterHelper = /^fastapi\.(?:(?:param_functions|params)\.)?(?:Body|Cookie|File|Form|Header|Path|Query)$/;
const literalDefault = new Set(['true', 'false', 'none', 'integer', 'float', 'string', 'concatenated_string',
  'list', 'tuple', 'dictionary', 'set', 'ellipsis', 'unary_operator', 'lambda']);
const parameterName = (node: PyNode) => nameOf(node) || (node.type === 'identifier' ? node.text :
  children(node).find(child => child.type === 'identifier')?.text);

function terminal(node: PyNode | undefined, module: PyModules, scope: Scope): string | boolean | number | null | undefined {
  const value = module.local(node && ref(scope, node));
  if (!value) return;
  switch (value.node.type) {
    case 'true': return true;
    case 'false': return false;
    case 'none': return null;
    case 'integer': return Number(value.node.text.replace(/_/g, ''));
    default: return stringLiteral(value.node);
  }
}

function condition(node: PyNode, module: PyModules, scope: Scope): boolean | undefined {
  if (node.type === 'comparison_operator') {
    const [left, right] = children(node);
    if (!left || !right || children(node).length !== 2) return;
    const a = terminal(left, module, scope);
    const b = terminal(right, module, scope);
    const operator = node.children.find(child => ['==', '!=', 'is', 'is not'].includes(child.type))?.type;
    if (a !== undefined && b !== undefined && operator) return ['==', 'is'].includes(operator) ? a === b : a !== b;
    return;
  }
  if (node.type === 'not_operator') {
    const operand = children(node)[0];
    const value = operand && condition(operand, module, scope);
    return value === undefined ? undefined : !value;
  }
  const value = terminal(node, module, scope);
  return value === undefined ? undefined : Boolean(value);
}

// With unknown set, every parameter is left unbound (for calls whose *args/**kwargs cannot be matched).
export function bindFunction(module: PyModules, fn: Ref, call: Ref, unknown = false) {
  if (!unknown && argumentsOf(call.node).some(arg => arg.type.endsWith('_splat'))) return;
  const args = new Map<string, Ref | null>();
  let index = 0;
  let keywordOnly = false;
  for (const param of children(field(fn.node, 'parameters'))) {
    if (param.type === 'keyword_separator') keywordOnly = true;
    const name = parameterName(param);
    if (!name) continue;
    const actual = unknown ? undefined : keyword(call.node, name) ?? (!keywordOnly ? positional(call.node, index++) : undefined);
    const fallback = field(param, 'value');
    args.set(name, actual ? ref(call.scope, actual) : fallback && !unknown ? ref(fn.scope, fallback) : null);
  }
  return module.scope(fn.scope.module, fn.node, identity(call) + '>' + identity(fn), fn.scope, args);
}

function returned(fn: Ref, scope: Scope, module: PyModules): Ref | undefined {
  const body = statements(fn.node).filter(node => node.type !== 'function_definition' &&
    !(node.type === 'expression_statement' && children(node)[0]?.type === 'string'));
  let result: PyNode | undefined;
  if (body.length === 1 && body[0].type === 'return_statement') result = children(body[0])[0];
  if (body[0]?.type === 'if_statement' && body.length <= 2) {
    const test = field(body[0], 'condition');
    const yes = statements(field(body[0], 'consequence') ?? body[0]);
    const alternative = field(body[0], 'alternative');
    const otherwise = field(alternative, 'body');
    const no = alternative ? body.length === 1 && alternative.type === 'else_clause' && statements(otherwise ?? alternative) : body.slice(1);
    if (!test || yes.length !== 1 || yes[0].type !== 'return_statement' || !no || no.length !== 1 || no[0].type !== 'return_statement') return;
    const value = condition(test, module, scope);
    if (value !== undefined) result = children(value ? yes[0] : no[0])[0];
  }
  if (result?.type === 'conditional_expression') {
    const [yes, test, no] = children(result);
    const value = test && condition(test, module, scope);
    result = value === undefined ? undefined : value ? yes : no;
  }
  return result && ref(scope, result);
}

export function classMember(module: PyModules, cls: Ref, name: string, seen = new Set<string>()): Ref | undefined {
  if (seen.size >= 12 || seen.has(identity(cls))) return;
  const path = new Set(seen).add(identity(cls));
  const body = module.scope(cls.scope.module, cls.node, identity(cls), cls.scope);
  const own = body.locals.get(name);
  if (own) return own.node.type === 'function_definition' ? ref(cls.scope, own.node) : own;
  for (const base of children(field(cls.node, 'superclasses'))) {
    const parent = module.local(ref(cls.scope, base));
    if (parent?.node.type === 'class_definition') {
      const member = classMember(module, parent, name, path);
      if (member) return member;
    }
  }
}

export function dependencyList(module: PyModules, value: Ref | undefined, scope: Dependency['scope'], issue: Diagnostic): Dependency[] {
  if (!value) return [];
  const list = module.local(value);
  if (list?.node.type === 'none') return [];
  if (!list || !['list', 'tuple'].includes(list.node.type)) {
    issue('dependencies list unresolved', site(value));
    return [];
  }
  return children(list.node).flatMap(node => {
    if (node.type.endsWith('_splat')) {
      issue('dependencies spread unresolved', site(ref(list.scope, node)));
      return [];
    }
    return [{ binding: ref(list.scope, node), scope }];
  });
}

export class Depends {
  private readonly cache = new Set<string>();
  private remaining = 2048;
  readonly layers: BackendLayer[] = [];
  readonly notes = new Map<string, string>();

  constructor(private readonly module: PyModules, private readonly issue: Diagnostic, private readonly legacySemantics: boolean) {}

  private annotated(annotation: Ref | undefined) {
    const value = this.module.local(annotation);
    if (!value) return;
    const [name, parameters] = children(value.node);
    if (
      !['generic_type', 'subscript'].includes(value.node.type) || !name ||
      !/^typing(?:_extensions)?\.Annotated$/.test(this.module.external(ref(value.scope, name)) ?? '')
    ) return;
    const [type, ...metadata] = value.node.type === 'generic_type' ? children(parameters) : children(value.node).slice(1);
    for (const entry of metadata) {
      const expression = unwrap(entry);
      const fn = expression && callee(expression);
      if (expression && fn && marker(this.module.external(ref(value.scope, fn)))) {
        return { binding: ref(value.scope, expression), annotation: type };
      }
    }
  }

  signature(fn: Ref, via: string[], scopes: string[], active: Set<string>) {
    for (const parameter of children(field(fn.node, 'parameters'))) {
      const name = parameterName(parameter);
      if (!name) continue;
      const defaultValue = field(parameter, 'value');
      const annotation = field(parameter, 'type');
      const binding = defaultValue && this.module.local(ref(fn.scope, defaultValue));
      const calleeName = binding?.node.type === 'call' ? this.module.constructorName(binding) : undefined;
      const dependency = binding && marker(calleeName) ? { binding, annotation } :
        this.annotated(annotation && ref(fn.scope, annotation));
      if (dependency && !marker(calleeName) && this.legacySemantics) {
        this.issue('Annotated dependency semantics not supported by FastAPI 0.79', site(ref(fn.scope, annotation ?? parameter)));
      }
      if (dependency) this.solve({ ...dependency, scope: 'param' }, [...via, `${nameOf(fn.node)}.${name}`], scopes, active);
      else if (defaultValue && !literalDefault.has(binding?.node.type ?? '') && !parameterHelper.test(calleeName ?? '')) {
        this.issue('parameter dependency default unresolved', site(ref(fn.scope, defaultValue)));
      }
    }
  }

  private classSignature(cls: Ref, at: Site) {
    if (classMember(this.module, cls, '__new__') ||
        children(field(cls.node, 'superclasses')).some(base => base.type === 'keyword_argument' && nameOf(base) === 'metaclass')) {
      this.issue('custom class constructor signature unresolved', at);
    }
    const init = classMember(this.module, cls, '__init__');
    if (!init && children(field(cls.node, 'superclasses')).length) this.issue('inherited class constructor signature unresolved', at);
    return init;
  }

  solve(dependency: Dependency, via: string[], inherited: string[], active: Set<string>) {
    const at = site(dependency.binding);
    if (this.remaining-- <= 0) {
      if (this.remaining === -1) this.issue('dependency analysis limit reached', at);
      return;
    }
    const binding = this.module.local(dependency.binding);
    if (binding?.node.type !== 'call' || !marker(this.module.constructorName(binding))) {
      this.issue('dependency binding unresolved', at);
      return;
    }
    const { node, scope } = binding;
    const explicit = positional(node) ?? keyword(node, 'dependency');
    const expression = explicit && explicit.type !== 'none' ? explicit : dependency.annotation;
    if (argumentsOf(node).some(arg => arg.type.endsWith('_splat'))) this.issue('dependency arguments unresolved', at);
    const raw = expression && ref(scope, expression);
    const resolved = this.module.resolve(raw);
    if (!raw || !resolved || 'module' in resolved) {
      this.issue('dependency callable unresolved', at);
      return;
    }

    // FastAPI 0.79 extends the shared list in place when inherited scopes are nonempty.
    const scopes = inherited.length ? inherited : [];
    const scopeList = keyword(node, 'scopes');
    if (scopeList) {
      const values = this.module.local(ref(scope, scopeList));
      if (values?.node.type !== 'none') {
        if (!values || !['tuple', 'list'].includes(values.node.type)) this.issue('security scopes unresolved', at);
        else for (const item of children(values.node)) {
          const value = terminal(item, this.module, values.scope);
          if (typeof value === 'string') scopes.push(value);
          else this.issue('security scopes unresolved', at);
        }
      }
    }
    const cacheOption = keyword(node, 'use_cache');
    const useCache = cacheOption ? terminal(cacheOption, this.module, scope) : true;
    if (typeof useCache !== 'boolean') this.issue('dependency use_cache unresolved', at);

    let name = raw.node.text.trim();
    let call: string | undefined;
    let fn: Ref | undefined;
    let key: string;
    let def: Ref | undefined;
    let possible = typeof useCache !== 'boolean';
    if ('external' in resolved) {
      key = resolved.external;
      if (!framework(resolved.external)) this.issue('external dependency sub-dependencies not indexed', at);
    } else {
      def = resolved;
      key = identity(resolved);
      if (resolved.node.type === 'function_definition') fn = resolved;
      else if (resolved.node.type === 'class_definition') fn = this.classSignature(resolved, at);
      else if (resolved.node.type === 'lambda') this.issue('lambda dependency signature unresolved', at);
      else if (resolved.node.type === 'call') {
        const functionNode = callee(resolved.node);
        if (!functionNode) return;
        const target = this.module.resolve(ref(resolved.scope, functionNode));
        name = functionNode.text;
        call = callText(resolved.node);
        // FastAPI dedups dependencies by callable identity. A decorated factory (lru_cache, cache, or
        // any wrapper) may return the same callable for separate calls, so identity is unknown.
        if (target && 'node' in target && target.node.parent?.type === 'decorated_definition') {
          this.issue('decorated dependency factory identity unresolved', at);
          possible = true;
        }
        if (target && 'node' in target && target.node.type === 'function_definition') {
          const local = bindFunction(this.module, target, resolved);
          const value = local && this.module.resolve(returned(target, local, this.module));
          if (value && 'node' in value && ['function_definition', 'class_definition'].includes(value.node.type)) {
            def = value;
            key = identity(value);
            fn = value.node.type === 'function_definition' ? value : this.classSignature(value, at);
            call += ' -> ' + nameOf(value.node);
          } else if (value && 'external' in value && framework(value.external)) {
            key = value.external;
            call += ' -> ' + value.external;
          } else {
            this.issue('dependency factory not resolved', at);
            def = target;
            possible = true;
          }
        } else if (target && 'node' in target && target.node.type === 'class_definition') {
          def = target;
          fn = classMember(this.module, target, '__call__');
          if (!fn) {
            const builtinBase = children(field(target.node, 'superclasses')).some(base =>
              framework(this.module.external(ref(target.scope, base)) ?? ''));
            if (!builtinBase) this.issue('callable instance signature unresolved', at);
          }
        } else if (!(target && 'external' in target && framework(target.external))) {
          this.issue('dependency factory not resolved', at);
          possible = true;
        }
      } else {
        this.issue('dependency callable unresolved', at);
        return;
      }
    }
    const effectiveScopes = [...new Set(scopes)].sort();
    // FastAPI 0.79 builds the key before it assigns dependant.security_scopes.
    const cacheKey = JSON.stringify([key, this.legacySemantics ? [] : effectiveScopes]);
    if (active.has(key) || active.size >= 24) {
      this.issue('dependency nesting unresolved', at);
      return;
    }
    const label = name + (call ?? '');
    if (fn) this.signature(fn, via, scopes, new Set(active).add(key));
    if (useCache === true && this.cache.has(cacheKey)) {
      if (!this.notes.has(cacheKey)) this.notes.set(cacheKey, `# cached: ${label} (reused at ${at.file}:${at.line})`);
      return;
    }
    this.cache.add(cacheKey);
    const definition = def && site(def);
    const body = fn && field(fn.node, 'body');
    const yields = !!body && [...descendants(body)].some(node => node.type === 'yield');
    const trail = via.length <= 3 ? via : [...via.slice(0, 1), '…', ...via.slice(-2)];
    const flags: NonNullable<BackendLayer['flags']> = [...yields ? ['yield'] as const : [], ...possible ? ['possible'] as const : []];
    this.layers.push({
      ...at, kind: 'dependency', scope: dependency.scope, name, call,
      def: definition && [definition.file, definition.line],
      via: [...trail.length ? ['via ' + trail.join(' > ')] : [], ...effectiveScopes.length ? ['scopes ' + JSON.stringify(effectiveScopes)] : []],
      flags: flags.length ? flags : undefined
    });
  }
}
