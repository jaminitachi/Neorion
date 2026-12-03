import type { BackendLayer, Site } from '../BackendTypes';
import { argumentsOf, callee, callText, children, descendants, field, keyword, nameOf, positional, statements, stringLiteral, unwrap, type PyNode } from '../treesitter/PySyntax';
import { identity, ref, site, type PyModules, type Ref, type Scope } from './PyModules';

export type Dependency = { binding: Ref; scope: BackendLayer['scope']; annotation?: PyNode; possible?: boolean };
export type Diagnostic = (reason: string, at: Site) => void;
// Whether the project's fastapi is at least a release: true or false when the version pins it (or a range's lower
// bound reaches it), undefined when it cannot be told.
export type FastApiVersion = { legacy: boolean; atLeast(release: number[]): boolean | undefined };

// FastAPI 0.129.0 analyze_param unpacks a TypeAliasType annotation (`type X = ...`, typing_extensions.TypeAliasType)
// once (`annotation = annotation.__value__`); earlier releases read it as a plain type.
const typeAliasRelease = [0, 129, 0];
// FastAPI 0.105.0 uses the last FastAPI-specific Annotated entry; earlier releases assert there is only one.
const lastEntryRelease = [0, 105, 0];
const typeAliasType = /^typing(?:_extensions)?\.TypeAliasType$/;
const annotatedType = /^typing(?:_extensions)?\.Annotated$/;
// Annotations from these modules are plain types: none of them is an Annotated alias carrying Depends.
const plainModules = /^(?:builtins|typing|typing_extensions|collections|datetime|uuid|decimal|enum|pathlib|ipaddress|fastapi|starlette|pydantic|pydantic_core|annotated_types)(?:\.|$)/;
const builtinTypes = new Set(['str', 'int', 'float', 'bool', 'bytes', 'bytearray', 'complex', 'dict', 'list', 'set', 'frozenset',
  'tuple', 'object', 'type', 'memoryview']);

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

  constructor(private readonly module: PyModules, private readonly issue: Diagnostic, private readonly version: FastApiVersion) {}

  // A `type X = ...` statement or a `TypeAliasType("X", value)` call: the aliased expression.
  private typeAlias(value: Ref): Ref | undefined {
    if (value.node.type === 'type_alias_statement') {
      const right = field(value.node, 'right');
      return right && ref(value.scope, right);
    }
    if (value.node.type === 'call' && typeAliasType.test(this.module.constructorName(value) ?? '')) {
      const aliased = keyword(value.node, 'value') ?? positional(value.node, 1);
      return aliased && ref(value.scope, aliased);
    }
  }

  private isAnnotated(value: Ref | undefined) {
    const name = value && ['generic_type', 'subscript'].includes(value.node.type) ? children(value.node)[0] : undefined;
    return !!name && annotatedType.test(this.module.external(ref(value!.scope, name)) ?? '');
  }

  // Annotated[T, *metadata] with a nested Annotated (directly or through a plain alias) flattened as typing does:
  // inner entries first. An inner TypeAliasType stays a type argument (typing does not flatten it).
  private metadata(value: Ref, depth = 0): { type?: PyNode; entries: Ref[] } {
    const [, parameters] = children(value.node);
    const [type, ...entries] = value.node.type === 'generic_type' ? children(parameters) : children(value.node).slice(1);
    const own = entries.map(entry => ref(value.scope, entry));
    const inner = type && this.module.local(ref(value.scope, type));
    if (inner && depth < 8 && this.isAnnotated(inner)) {
      const nested = this.metadata(inner, depth + 1);
      return { type: nested.type, entries: [...nested.entries, ...own] };
    }
    return { type, entries: own };
  }

  // The dependency an annotation declares through Annotated metadata, as FastAPI reads the parameter. A plain or
  // TypeAlias-annotated assignment is the Annotated object itself; a TypeAliasType is unpacked once by FastAPI 0.129+.
  private annotated(annotation: Ref, label: string): Dependency | undefined {
    let value = this.module.local(annotation);
    if (!value) return;
    const at = site(annotation);
    const aliased = this.typeAlias(value);
    let possible = false;
    if (aliased) {
      value = this.module.local(aliased);
      if (!value) return;
      const inner = this.typeAlias(value);
      if (inner && this.isAnnotated(this.module.local(inner))) {
        this.issue(`parameter annotation ${label} is a type alias of a type alias; FastAPI unpacks one level`, at);
        return;
      }
      if (!this.isAnnotated(value)) return;
      const supported = this.version.atLeast(typeAliasRelease);
      if (supported === false) {
        this.issue(`parameter annotation ${label} is a type alias; FastAPI before 0.129.0 does not unpack it`, at);
        return;
      }
      if (supported === undefined) {
        this.issue(`parameter annotation ${label} is a type alias; FastAPI unpacks it from 0.129.0`, at);
        possible = true;
      }
    }
    if (!this.isAnnotated(value)) return;
    const { type, entries } = this.metadata(value);
    const specific = entries.flatMap(entry => {
      const expression = unwrap(entry.node);
      if (!expression || literalDefault.has(expression.type)) return [];
      const resolved = this.module.resolve(ref(entry.scope, expression));
      const local = resolved && 'node' in resolved ? resolved : undefined;
      const name = local?.node.type === 'call' ? this.module.constructorName(local) : undefined;
      if (name && marker(name)) return [{ dependency: local }];
      if (name && parameterHelper.test(name)) return [{ dependency: undefined }];
      // Metadata FastAPI ignores: a framework or typing object, a project class or an instance of one.
      const target = local?.node.type === 'call' ? this.module.resolve(ref(local.scope, callee(local.node)!)) : resolved;
      if (name ? plainModules.test(name) : target && ('external' in target ? plainModules.test(target.external) :
        'node' in target && target.node.type === 'class_definition')) return [];
      this.issue(`Annotated metadata ${expression.text.slice(0, 60)} unresolved; may carry Depends`, site(ref(entry.scope, expression)));
      return [];
    });
    const last = specific[specific.length - 1];
    if (specific.length > 1 && this.version.atLeast(lastEntryRelease) !== true) {
      this.issue(`parameter annotation ${label} has several FastAPI Annotated entries; FastAPI 0.105.0+ uses the last`, at);
    }
    return last?.dependency && { binding: last.dependency, annotation: type, scope: 'param', possible };
  }

  // Whether an annotation is known not to declare a dependency: a builtin, a class, a typing generic or union, or a
  // name from the standard typing and web framework modules. Anything else (an unresolved or imported alias) may
  // be an Annotated alias carrying Depends.
  private plain(value: Ref, depth = 0): boolean {
    const node = unwrap(value.node);
    if (!node || depth > 8) return false;
    // A union (`X | None`) is not Annotated at the top level, whatever its members are.
    if (['none', 'binary_operator'].includes(node.type)) return true;
    if (['generic_type', 'subscript'].includes(node.type)) {
      // A subscripted type alias (`Alias[int]`) is a generic alias FastAPI does not unpack; its meaning is not modelled.
      const base = ref(value.scope, children(node)[0] ?? node);
      const target = this.module.local(base);
      return !(target && this.typeAlias(target)) && this.plain(base, depth + 1);
    }
    if (!['identifier', 'attribute'].includes(node.type)) return false;
    const resolved = this.module.resolve(ref(value.scope, node));
    if (!resolved) return node.type === 'identifier' && builtinTypes.has(node.text) && !this.bound(value.scope, node.text);
    if ('module' in resolved) return false;
    if ('external' in resolved) return plainModules.test(resolved.external);
    if (resolved.node.type === 'class_definition') return true;
    const aliased = this.typeAlias(resolved);
    if (aliased) return this.plain(aliased, depth + 1);
    if (resolved.node.type === 'call') return plainModules.test(this.module.constructorName(resolved) ?? '');
    return resolved.node !== node && ['identifier', 'attribute', 'generic_type', 'subscript', 'none', 'binary_operator'].includes(resolved.node.type) &&
      this.plain(resolved, depth + 1);
  }

  private bound(scope: Scope | undefined, name: string): boolean {
    for (; scope; scope = scope.parent) if (scope.locals.has(name) || scope.imports.has(name) || scope.args?.has(name)) return true;
    return false;
  }

  signature(fn: Ref, via: string[], scopes: string[], active: Set<string>) {
    for (const parameter of children(field(fn.node, 'parameters'))) {
      const name = parameterName(parameter);
      if (!name) continue;
      const defaultValue = field(parameter, 'value');
      const annotation = field(parameter, 'type');
      const binding = defaultValue && this.module.local(ref(fn.scope, defaultValue));
      const calleeName = binding?.node.type === 'call' ? this.module.constructorName(binding) : undefined;
      const text = annotation?.text.replace(/\s+/g, ' ') ?? '';
      const label = text.length > 60 ? text.slice(0, 57) + '...' : text;
      const dependency = binding && marker(calleeName) ? { binding, annotation, scope: 'param' as const } :
        annotation && this.annotated(ref(fn.scope, annotation), label);
      if (dependency && !marker(calleeName) && this.version.legacy) {
        this.issue('Annotated dependency semantics not supported by FastAPI 0.79', site(ref(fn.scope, annotation ?? parameter)));
      }
      if (dependency) this.solve(dependency, [...via, `${nameOf(fn.node)}.${name}`], scopes, active);
      else {
        if (defaultValue && !literalDefault.has(binding?.node.type ?? '') && !parameterHelper.test(calleeName ?? '')) {
          this.issue('parameter dependency default unresolved', site(ref(fn.scope, defaultValue)));
        }
        if (annotation && !this.plain(ref(fn.scope, annotation))) {
          this.issue(`parameter annotation ${label} unresolved; may carry Depends`, site(ref(fn.scope, annotation)));
        }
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
    let possible = typeof useCache !== 'boolean' || !!dependency.possible;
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
    const cacheKey = JSON.stringify([key, this.version.legacy ? [] : effectiveScopes]);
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
