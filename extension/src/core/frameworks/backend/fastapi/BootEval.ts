import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { BackendIssue, Site } from '../BackendTypes';
import { RunEnv } from '../RunEnv';
import {
  argumentsOf, callee, children, definition, descendants, field, keyword, nameOf, positional, statements, stringLiteral, unwrap,
  type PyModule, type PyNode
} from '../treesitter/PySyntax';
import { identity, ref, site, type PyModules, type Ref, type Scope } from './PyModules';

// One assumption a value rests on: an env var or settings field read at its default, rendered as a `# assumes` note.
// An empty list means the value is exact.
export type GuardAssumption = { note: string; at: Site; kind: 'settings' | 'env'; summary: string; envFile?: boolean };
export type GuardResult = { value: boolean; text: string; negatedText: string; at: Site; assumptions: GuardAssumption[]; env: boolean; detail: string };
export type Prim = string | number | boolean | null;
// Reports a partial on a list of issues at a site (Registration keeps the module each issue was added from).
export type IssueSink = (issues: BackendIssue[], reason: string, at: Ref) => void;

type EvalVal = Prim | EvalVal[];
type Env = Map<string, EvalVal | undefined>;
const NEXT = Symbol('next');
const truthy = (v: EvalVal): boolean => Array.isArray(v) || typeof v === 'string' ? v.length > 0 : typeof v === 'number' ? v !== 0 : !!v;
const pyRepr = (v: EvalVal): string => v === null ? 'None' : typeof v === 'boolean' ? (v ? 'True' : 'False') : typeof v === 'string' ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(pyRepr).join(', ')}]` : String(v);
const pyEq = (a: EvalVal, b: EvalVal): boolean => (typeof a === 'boolean' || typeof a === 'number') && (typeof b === 'boolean' || typeof b === 'number')
  ? Number(a) === Number(b) : Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => pyEq(x, b[i])) : a === b;

function pyCmp(op: string, a: EvalVal, b: EvalVal): boolean | undefined {
  if (op === '==' || op === '!=') return (op === '==') === pyEq(a, b);
  if (op === 'is' || op === 'is not') return a === null || typeof a === 'boolean' || b === null || typeof b === 'boolean' ? (op === 'is') === (a === b) : typeof a !== typeof b ? op === 'is not' : undefined;
  if (op === 'in' || op === 'not in') return Array.isArray(b) ? (op === 'in') === b.some(x => pyEq(a, x)) : typeof a === 'string' && typeof b === 'string' ? (op === 'in') === b.includes(a) : undefined;
  const d = (typeof a === 'number' || typeof a === 'boolean') && (typeof b === 'number' || typeof b === 'boolean') ? Number(a) - Number(b) : typeof a === 'string' && typeof b === 'string' ? (a < b ? -1 : a > b ? 1 : 0) : undefined;
  return d === undefined ? undefined : op === '<' ? d < 0 : op === '<=' ? d <= 0 : op === '>' ? d > 0 : op === '>=' ? d >= 0 : undefined;
}

// With unknown set, every parameter is left unbound (for calls whose *args/**kwargs cannot be matched).
function parameterName(node: PyNode) {
  return nameOf(node) || (node.type === 'identifier' ? node.text : children(node).find(child => child.type === 'identifier')?.text);
}

// Field values passed to a settings constructor (`Settings(api_prefix="/x")`, positional or ** arguments) override the
// class defaults; underscore options such as `_env_file` do not.
export function overridesSettings(call: PyNode) {
  return argumentsOf(call).some(arg => arg.type !== 'keyword_argument' || !(field(arg, 'name')?.text ?? '').startsWith('_'));
}

export function classMember(modules: PyModules, cls: Ref, name: string, seen = new Set<string>()): Ref | undefined {
  if (seen.size >= 12 || seen.has(identity(cls))) return;
  const path = new Set(seen).add(identity(cls));
  const body = modules.scope(cls.scope.module, cls.node, identity(cls), cls.scope);
  const own = body.locals.get(name);
  if (own) return own.node.type === 'function_definition' ? ref(cls.scope, own.node) : own;
  for (const base of children(field(cls.node, 'superclasses'))) {
    const parent = modules.local(ref(cls.scope, base));
    if (parent?.node.type === 'class_definition') {
      const member = classMember(modules, parent, name, path);
      if (member) return member;
    }
  }
}

/**
 * The one evaluator of FastAPI boot-time Python: configuration guards at declared settings defaults and RunEnv,
 * constant values, settings field defaults, call bindings and the return a function reaches. It never runs a body for
 * its effects; Registration walks statements and asks it for values.
 */
export class BootEval {
  private readonly unsafeGlobals = new WeakMap<PyModule['tree'], Set<string>>();
  private readonly constants = new Map<string, { value: EvalVal; assumptions: GuardAssumption[] }>();
  private readonly rebindCache = new WeakMap<PyModule['tree'], Map<string, { sites: PyNode[]; unsafe: boolean }>>();
  private readonly runEnv: RunEnv;
  constructor(private readonly modules: PyModules, private readonly root: string, private readonly report: IssueSink) {
    this.runEnv = new RunEnv(root);
  }

  /** Evaluates `condition` under defaults/RunEnv, returning undefined when runtime or conflicting. */
  guard(scope: Scope, condition: PyNode | undefined): GuardResult | undefined {
    // In a function that rebinds a parameter, registrations in the branch may read the rebound value, which the
    // registration side does not replay: the guard stays undetermined.
    for (let s: Scope | undefined = scope; condition && s?.parent; s = s.parent)
      for (const name of s.args?.keys() ?? []) {
        const fn = this.owner(condition, name), r = fn && this.rebinds(fn.fn, name);
        if (r && (r.unsafe || r.sites.length)) return;
      }
    const node = unwrap(condition), assumptions: GuardAssumption[] = [], value = node && this.eval(ref(scope, node), new Map(), assumptions, new Set(), 0);
    if (!node || value === undefined) return;
    const text = node.text.replace(/\s*\r?\n\s*/g, ' '), inner = node.type === 'not_operator' ? unwrap(field(node, 'argument')) : undefined;
    return { value: truthy(value), text, negatedText: inner ? inner.text.replace(/\s*\r?\n\s*/g, ' ') : `not ${node.type === 'boolean_operator' ? `(${text})` : text}`,
      at: site(ref(scope, node)), assumptions, env: assumptions.some(a => a.envFile || a.kind === 'env'), detail: [...new Set(assumptions.map(a => a.summary))].join(', ') };
  }

  /** The exact value of an expression: a constant with no assumption behind it, else undefined. */
  prim(value: Ref | undefined): Prim | undefined {
    const out: GuardAssumption[] = [], v = value && this.eval(value, new Map(), out, new Set(), 0);
    return v === undefined || Array.isArray(v) || out.length ? undefined : v;
  }

  /** The exact truth of a condition, without assumptions. */
  decided(scope: Scope, condition: PyNode): boolean | undefined {
    const out: GuardAssumption[] = [], v = this.eval(ref(scope, condition), new Map(), out, new Set(), 0);
    return v === undefined || out.length ? undefined : truthy(v);
  }

  // ---- call binding -------------------------------------------------------------------------------------------------

  /** Binds a call's arguments to a function's parameters, as a scope for its body. With unknown set, every parameter is
   * left unbound (for calls whose *args/**kwargs cannot be matched). */
  bind(fn: Ref, call: Ref, unknown = false): Scope | undefined {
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
    return this.modules.scope(fn.scope.module, fn.node, identity(call) + '>' + identity(fn), fn.scope, args);
  }

  /** The expression a dependency factory returns: its single return, or the branch of a leading `if`/`else` (or a
   * conditional expression) whose condition is decided exactly. */
  returned(fn: Ref, scope: Scope): Ref | undefined {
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
      const value = this.condition(test, scope);
      if (value !== undefined) result = children(value ? yes[0] : no[0])[0];
    }
    if (result?.type === 'conditional_expression') {
      const [yes, test, no] = children(result);
      const value = test && this.condition(test, scope);
      result = value === undefined ? undefined : value ? yes : no;
    }
    return result && ref(scope, result);
  }

  private terminal(node: PyNode | undefined, scope: Scope): Prim | undefined {
    const value = this.modules.local(node && ref(scope, node));
    if (!value) return;
    switch (value.node.type) {
      case 'true': return true;
      case 'false': return false;
      case 'none': return null;
      case 'integer': return Number(value.node.text.replace(/_/g, ''));
      default: return stringLiteral(value.node);
    }
  }

  /** A literal option value (`use_cache=False`, a scope name), read through the name it is bound to. */
  literal(node: PyNode | undefined, scope: Scope): Prim | undefined {
    return this.terminal(node, scope);
  }

  private condition(node: PyNode, scope: Scope): boolean | undefined {
    if (node.type === 'comparison_operator') {
      const [left, right] = children(node);
      if (!left || !right || children(node).length !== 2) return;
      const a = this.terminal(left, scope);
      const b = this.terminal(right, scope);
      const operator = node.children.find(child => ['==', '!=', 'is', 'is not'].includes(child.type))?.type;
      if (a !== undefined && b !== undefined && operator) return ['==', 'is'].includes(operator) ? a === b : a !== b;
      return;
    }
    if (node.type === 'not_operator') {
      const operand = children(node)[0];
      const value = operand && this.condition(operand, scope);
      return value === undefined ? undefined : !value;
    }
    const value = this.terminal(node, scope);
    return value === undefined ? undefined : Boolean(value);
  }

  // ---- settings (pydantic BaseSettings) -----------------------------------------------------------------------------

  private settingsClass(candidate: Ref, seen = new Set<string>()): boolean {
    if (seen.has(identity(candidate)) || seen.size >= 12) return false;
    const path = new Set(seen).add(identity(candidate));
    return children(field(candidate.node, 'superclasses')).some(base => {
      const value = this.modules.resolve(ref(candidate.scope, base));
      return !!value && ('external' in value ? /^pydantic(?:_settings|\.env_settings)?\.BaseSettings$/.test(value.external) :
        'node' in value && value.node.type === 'class_definition' && this.settingsClass(value, path));
    });
  }

  /** The settings field an attribute read (`get_settings().api_prefix`, `Settings().flag`) takes its default from. With
   * issues, the env files that may override it are added there. */
  settingsProperty(value: Ref, name: string, issues?: BackendIssue[]) {
    const object = field(value.node, 'object');
    const receiver = this.modules.local(object && ref(value.scope, object));
    if (receiver?.node.type !== 'call') return;
    const fn = callee(receiver.node);
    const target = this.modules.local(fn && ref(receiver.scope, fn));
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
      const cls = this.modules.local(annotation ? ref(target.scope, annotation) : firstFn && ref(target.scope, firstFn));
      if (cls?.node.type !== 'class_definition' || !this.settingsClass(cls)) return;
      // A return may also build a class picked at runtime (`config = environments[env]; return config()`): the default
      // holds only when every candidate class reads the same field declaration and nothing else sets it.
      const local = this.modules.scope(target.scope.module, target.node, identity(target) + '#settings', target.scope);
      const candidates: Ref[] = [];
      const plain = returns.length > 0 && returns.every(node => {
        const value = unwrap(children(node)[0]);
        if (value?.type !== 'call' || overridesSettings(value)) return false;
        const fn = callee(value);
        if (this.modules.local(fn && ref(target.scope, fn))?.node === cls.node) return candidates.push(cls) > 0;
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
      const literal = this.modules.local(object && ref(bound.scope, object));
      if (!literal || literal.scope.parent || !['dictionary', 'tuple', 'list'].includes(literal.node.type)) return;
      const values = children(literal.node).map(entry => literal.node.type !== 'dictionary' ? entry : entry.type === 'pair' ? field(entry, 'value') : undefined);
      if (values.some(entry => !entry || entry.type === 'list_splat')) return;
      entries = values.map(entry => ref(literal.scope, entry!));
    }
    const classes = entries.map(entry => this.modules.local(entry));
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
      const parent = this.modules.local(ref(cls.scope, base));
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
        if (!path) this.report(issues, 'settings env_file unresolved', ref(cls.scope, file));
        else if (path !== '.env' || !issues.some(issue => issue.file === '.env')) {
          issues.push({ file: path, line: 1, reason: 'settings prefix may be overridden by env file' });
        }
      }
    }
    return classMember(this.modules, cls, name);
  }

  /** The default a settings field declares: its value, or the default of `Field(default)` / `Field(default=...)`
   * (pydantic). `Field(...)` (required) and `default_factory=` have no literal default. */
  settingsDefault(member: Ref): Ref | undefined {
    if (member.node.type !== 'call') return member;
    if (!/^pydantic(?:\.fields)?\.Field$/.test(this.modules.constructorName(member) ?? '') || keyword(member.node, 'default_factory') ||
        argumentsOf(member.node).some(arg => arg.type.endsWith('_splat'))) return;
    const value = positional(member.node) ?? keyword(member.node, 'default');
    return value && value.type !== 'ellipsis' ? ref(member.scope, value) : undefined;
  }

  // ---- the evaluator -------------------------------------------------------------------------------------------------

  private unsafeGlobal(module: PyModule, name: string): boolean {
    let bad = this.unsafeGlobals.get(module.tree);
    if (!bad) {
      bad = new Set(module.tree.rootNode.descendantsOfType('global_statement').flatMap(s => children(s!).filter(c => c.type === 'identifier').map(c => c.text)));
      const counts = new Map<string, number>();
      for (const s of statements(module.tree.rootNode)) {
        if (s.type === 'expression_statement') { const l = children(s)[0]?.type === 'assignment' ? field(children(s)[0], 'left') : undefined; if (l?.type === 'identifier') counts.set(l.text, (counts.get(l.text) ?? 0) + 1); }
        else if (!/function|class|import/.test(s.type)) for (const d of descendants(s)) if (d.type === 'assignment') { const l = field(d, 'left'); if (l?.type === 'identifier') bad.add(l.text); }
      }
      for (const [k, n] of counts) if (n > 1) bad.add(k);
      this.unsafeGlobals.set(module.tree, bad);
    }
    return bad.has(name);
  }

  private eval(value: Ref, env: Env, out: GuardAssumption[], seen: Set<string>, depth: number): EvalVal | undefined {
    const node = depth <= 16 ? unwrap(value.node) : undefined;
    if (!node) return;
    const { scope } = value, sub = (n?: PyNode, o = out) => n ? this.eval(ref(scope, n), env, o, seen, depth + 1) : undefined;
    switch (node.type) {
      case 'true': case 'false': return node.type === 'true';
      case 'none': return null;
      case 'integer': return /^\d[\d_]*$/.test(node.text) ? Number(node.text.replace(/_/g, '')) : undefined;
      case 'string': { const s = stringLiteral(node); return s !== undefined && !s.includes('\\') ? s : undefined; }
      case 'list': case 'tuple': { const items: EvalVal[] = []; for (const c of children(node)) { const v = !c.type.endsWith('_splat') ? sub(c) : undefined; if (v === undefined) return; items.push(v); } return items; }
      case 'not_operator': { const v = sub(field(node, 'argument')); return v === undefined ? undefined : !truthy(v); }
      case 'boolean_operator': {
        const op = field(node, 'operator')?.text, ln: GuardAssumption[] = [], rn: GuardAssumption[] = [], l = sub(field(node, 'left'), ln);
        if (l === undefined || op !== 'and' && op !== 'or') return;
        if (op === 'and' && !truthy(l) || op === 'or' && truthy(l)) { out.push(...ln); return l; }
        const r = sub(field(node, 'right'), rn); if (r !== undefined) out.push(...ln, ...rn); return r;
      }
      case 'conditional_expression': { const [y, t, n] = children(node), c = sub(t); return c === undefined ? undefined : sub(truthy(c) ? y : n); }
      case 'comparison_operator': {
        const parts = node.children.filter(c => c.type !== 'comment'); let l = sub(parts[0]);
        if (l === undefined || parts.length < 3 || parts.length % 2 === 0) return;
        for (let i = 1; i < parts.length; i += 2) {
          const op = parts[i].type;
          if ((op === 'in' || op === 'not in') && typeof l === 'string' && this.modules.external(ref(scope, parts[i + 1])) === 'os.environ') {
            const v = this.envValue(l, ref(scope, parts[i + 1]), out); if (v === undefined) return;
            if ((op === 'in') === (v === null)) return false; l = v ?? ''; continue;
          }
          const r = sub(parts[i + 1]), ok = r !== undefined ? pyCmp(op, l, r) : undefined;
          if (!ok) return ok === false ? false : undefined; l = r!;
        }
        return true;
      }
      case 'list_comprehension': return field(node, 'body') ? this.comp(children(node).slice(1), field(node, 'body')!, scope, env, out, seen, depth + 1) : undefined;
      case 'identifier': return this.evalName(value, env, out, seen, depth);
      case 'attribute': return this.evalAttr(value, out, seen, depth);
      case 'call': return this.evalCall(value, env, out, seen, depth);
    }
  }

  private evalBinding(target: Ref, name: string, out: GuardAssumption[], seen: Set<string>, depth: number): EvalVal | undefined {
    if (!target.scope.parent && this.unsafeGlobal(target.scope.module, name)) return;
    if (target.scope.parent) return this.eval(target, new Map(), out, seen, depth);
    const key = identity(target); let cached = this.constants.get(key);
    if (!cached) { const own: GuardAssumption[] = [], v = this.eval(target, new Map(), own, seen, depth); if (v === undefined) return; this.constants.set(key, cached = { value: v, assumptions: own }); }
    out.push(...cached.assumptions); return cached.value;
  }

  private evalName(value: Ref, env: Env, out: GuardAssumption[], seen: Set<string>, depth: number): EvalVal | undefined {
    const { scope, node } = value, key = identity(value);
    if (env.has(node.text)) return env.get(node.text);
    if (seen.has(key)) return;
    if (scope.args?.has(node.text)) {
      const b = scope.args.get(node.text), start = (o = out) => b ? this.eval(b, new Map(), o, new Set(seen).add(key), depth + 1) : undefined;
      const fn = scope.parent ? this.owner(node, node.text) : undefined, rebinds = fn && this.rebinds(fn.fn, node.text);
      if (!rebinds || !rebinds.unsafe && !rebinds.sites.length) return start();
      // A parameter rebound in the body is not its default/argument: replay the rebinding statements before the read.
      if (rebinds.unsafe || fn!.closure) return;
      const own: GuardAssumption[] = [], r = this.fold(field(fn!.fn, 'body')!, scope, node.text, node.startIndex, rebinds.sites, start(own), own, new Set(seen).add(key), depth + 1);
      if (r === NEXT || r === undefined) return; out.push(...own); return r;
    }
    if (scope.parent && scope.locals.has(node.text)) {
      const bound = scope.locals.get(node.text), fn = bound && this.owner(node, node.text, bound.node);
      if (fn && this.rebinds(fn.fn, node.text).unsafe) return;
    }
    const local = scope.locals.has(node.text), resolved = local ? scope.locals.get(node.text) : scope.imports.has(node.text) ? this.modules.resolve(value) : undefined;
    if (local || scope.imports.has(node.text)) {
      if (!resolved || !('node' in resolved) || local && resolved.scope === scope && scope.parent && resolved.node.startIndex > node.startIndex) return;
      return this.evalBinding(resolved, local ? node.text : scope.imports.get(node.text)!.member ?? node.text, out, new Set(seen).add(key), depth + 1);
    }
    return scope.parent ? this.evalName(ref(scope.parent, node), env, out, seen, depth) : undefined;
  }

  // The function whose parameter `name` (or, given `binding`, whose local) the read at `node` refers to, and whether the
  // read sits in a nested def/lambda/class (a closure sees the last rebinding, not the one before the read).
  private owner(node: PyNode, name: string, binding?: PyNode): { fn: PyNode; closure: boolean } | undefined {
    let closure = false;
    for (let n = node.parent; n; n = n.parent) {
      if (n.type === 'function_definition' && (binding ? binding.startIndex >= n.startIndex && binding.endIndex <= n.endIndex
        : children(field(n, 'parameters')).some(p => (p.type === 'identifier' ? p.text : nameOf(p) || children(p).find(c => c.type === 'identifier')?.text) === name))) return { fn: n, closure };
      if (/^(?:function_definition|lambda|class_definition)$/.test(n.type)) closure = true;
    }
  }

  // Statements in `fn` (outside nested scopes) that rebind `name`. Plain `name = expr` statements are foldable; any other
  // rebinding (augmented assignment, walrus, for/with/except/match targets, del, import, def/class, global/nonlocal,
  // tuple or chained targets, in-place mutation) makes the value statically unknown.
  private rebinds(fn: PyNode, name: string): { sites: PyNode[]; unsafe: boolean } {
    const key = `${fn.startIndex}:${name}`, cached = this.rebindCache.get(fn.tree)?.get(key);
    if (cached) return cached;
    const sites: PyNode[] = []; let unsafe = false;
    const names = (n: PyNode | undefined): boolean => !!n && (n.type === 'identifier' ? n.text === name : !/^(?:attribute|subscript|call)$/.test(n.type) && children(n).some(names));
    const walk = (n: PyNode, nested: boolean) => {
      for (const c of children(n)) {
        const t = c.type, fnc = t === 'call' ? callee(c) : undefined;
        if (/^(?:global|nonlocal)_statement$/.test(t) && children(c).some(i => i.text === name)) unsafe = true;
        else if (nested) { /* only global/nonlocal reach out of a nested scope */ }
        else if (t === 'assignment' || t === 'augmented_assignment') {
          const left = field(c, 'left');
          if (t === 'assignment' && left?.type === 'identifier' && left.text === name && field(c, 'right')?.type !== 'assignment' && c.parent?.type === 'expression_statement') sites.push(c.parent);
          else if (names(left) || /^(?:attribute|subscript)$/.test(left?.type ?? '') && field(left!, left!.type === 'attribute' ? 'object' : 'value')?.text === name) unsafe = true;
        } else if (t === 'named_expression' ? field(c, 'name')?.text === name
          : t === 'for_statement' ? names(field(c, 'left'))
          : t === 'as_pattern' ? names(field(c, 'alias'))
          : t === 'except_clause' ? children(c).some((i, k, all) => all[k - 1]?.type === 'as' && names(i))
          : t === 'case_pattern' || t === 'delete_statement' ? names(c)
          : /^import_(?:from_)?statement$/.test(t) ? children(c).some(i => (field(i, 'alias') ?? i).text.split('.')[0] === name)
          : t === 'function_definition' || t === 'class_definition' ? nameOf(c) === name
          : !!fnc && field(fnc, 'object')?.text === name && /^(?:append|clear|extend|insert|pop|remove|reverse|sort|update|setdefault|add|discard|popitem)$/.test(field(fnc, 'attribute')?.text ?? '')) unsafe = true;
        walk(c, nested || /^(?:function_definition|lambda|class_definition)$/.test(t));
      }
    };
    walk(field(fn, 'body')!, false);
    let byFn = this.rebindCache.get(fn.tree); if (!byFn) this.rebindCache.set(fn.tree, byFn = new Map());
    const res = { sites, unsafe }; byFn.set(key, res); return res;
  }

  // Replays the statements of `block` before offset `pos` that rebind `name`, starting from `cur`: plain assignments in
  // order, and `if` chains whose conditions are decidable. NEXT when the value cannot be folded statically.
  private fold(block: PyNode, scope: Scope, name: string, pos: number, sites: PyNode[], cur: EvalVal | undefined, out: GuardAssumption[], seen: Set<string>, depth: number): EvalVal | undefined | typeof NEXT {
    const isSite = (s: PyNode) => sites.some(x => x.id === s.id), holds = (s: PyNode) => sites.some(x => x.startIndex >= s.startIndex && x.endIndex <= s.endIndex);
    const ev = (n: PyNode) => this.eval(ref(scope, n), new Map([[name, cur]]), out, seen, depth + 1);
    const clauses = (stmt: PyNode) => [stmt, ...children(stmt).filter(n => /^(?:elif|else)_clause$/.test(n.type))].map(c => ({ cond: field(c, 'condition'), body: field(c, 'consequence') ?? field(c, 'body') }));
    for (const stmt of statements(block)) {
      if (stmt.startIndex > pos) break;
      if (pos < stmt.endIndex) {
        // The read itself: inside an `if` body, keep replaying that body; elsewhere the rebinding must not share its statement.
        const body = stmt.type === 'if_statement' ? clauses(stmt).find(c => c.body && pos >= c.body.startIndex && pos < c.body.endIndex)?.body : undefined;
        return body ? this.fold(body, scope, name, pos, sites, cur, out, seen, depth) : holds(stmt) && !isSite(stmt) && stmt.type !== 'if_statement' ? NEXT : cur;
      }
      if (!holds(stmt)) continue;
      if (isSite(stmt)) { cur = ev(field(children(stmt)[0], 'right')!); if (cur === undefined) return NEXT; continue; }
      if (stmt.type !== 'if_statement') return NEXT;
      for (const { cond, body } of clauses(stmt)) {
        const v = cond ? ev(cond) : true;
        if (v === undefined) return NEXT;
        if (!truthy(v)) continue;
        const r = body ? this.fold(body, scope, name, body.endIndex, sites, cur, out, seen, depth) : cur;
        if (r === NEXT) return NEXT; cur = r; break;
      }
    }
    return cur;
  }

  private evalAttr(value: Ref, out: GuardAssumption[], seen: Set<string>, depth: number): EvalVal | undefined {
    const resolved = this.modules.resolve(value);
    if (resolved && 'node' in resolved && resolved.node.id !== value.node.id) {
      return this.evalBinding(resolved, field(value.node, 'attribute')?.text ?? '', out, new Set(seen).add(identity(value)), depth + 1);
    }
    const target = resolved && 'node' in resolved && resolved.node.type === 'attribute' ? resolved : value, attr = field(target.node, 'attribute')?.text ?? '', issues: BackendIssue[] = [];
    const member = this.settingsProperty(target, attr, issues);
    if (!member) return;
    for (const k of new Set([attr, attr.toUpperCase(), attr.toLowerCase()])) if (this.runEnv.get(k, target.scope.module.file) === null || this.runEnv.get(k, member.scope.module.file) === null) return;
    const fallback = this.settingsDefault(member), before = out.length, val = fallback && this.eval(fallback, new Map(), out, new Set(seen).add(identity(value)), depth + 1);
    if (val === undefined) return;
    if (out.length === before) {
      const at = site(member), lhs = value.node.text.replace(/\s*\r?\n\s*/g, ' ');
      out.push({ note: `# assumes default ${lhs}=${pyRepr(val)} (${at.file}:${at.line}; env may override)`, at, kind: 'settings', summary: `${lhs}=${pyRepr(val)}`, envFile: issues.length > 0 });
    }
    return val;
  }

  private envValue(key: string, atRef: Ref, out: GuardAssumption[], defVal: EvalVal = null): EvalVal | undefined {
    const hit = this.runEnv.get(key, atRef.scope.module.file); if (hit === null) return;
    const at = site(atRef);
    out.push(hit
      ? { note: `# assumes ${key}=${JSON.stringify(hit.value)} (${hit.source}; env may override)`, at, kind: 'env', summary: `${key}=${JSON.stringify(hit.value)}`, envFile: true }
      : { note: `# assumes ${key} unset -> default ${pyRepr(defVal)} (${at.file}:${at.line}; env may override)`, at, kind: 'env', summary: `${key} unset -> ${pyRepr(defVal)}` });
    return hit ? hit.value : defVal;
  }

  private evalCall(call: Ref, env: Env, out: GuardAssumption[], seen: Set<string>, depth: number): EvalVal | undefined {
    const args = argumentsOf(call.node), fnNode = !args.some(a => a.type.endsWith('_splat')) ? callee(call.node) : undefined;
    if (!fnNode) return;
    const ext = this.modules.external(ref(call.scope, fnNode)), sub = (n?: PyNode) => n ? this.eval(ref(call.scope, n), env, out, seen, depth + 1) : undefined;
    if (ext === 'os.getenv' || ext === 'os.environ.get') {
      const k = sub(positional(call.node) ?? keyword(call.node, 'key')); if (typeof k !== 'string') return;
      const dNode = positional(call.node, 1) ?? keyword(call.node, 'default'), defVal = dNode ? sub(dNode) : null;
      return defVal === undefined && !this.runEnv.get(k, call.scope.module.file) ? undefined : this.envValue(k, call, out, defVal ?? null);
    }
    if (fnNode.type === 'identifier' && !env.has(fnNode.text) && !call.scope.locals.has(fnNode.text) && !call.scope.args?.has(fnNode.text) && !call.scope.imports.has(fnNode.text)) {
      if (args.some(a => a.type === 'keyword_argument') || args.length > 1) return;
      const v = args.length ? sub(args[0]) : undefined; if (args.length && v === undefined) return;
      return fnNode.text === 'len' ? (typeof v === 'string' || Array.isArray(v) ? v.length : undefined)
        : fnNode.text === 'bool' ? (v !== undefined ? truthy(v) : false)
        : fnNode.text === 'list' ? (!args.length ? [] : typeof v === 'string' ? [...v] : Array.isArray(v) ? [...v] : undefined) : undefined;
    }
    if (fnNode.type === 'attribute') {
      const recvNode = field(fnNode, 'object'), method = field(fnNode, 'attribute')?.text, mod = recvNode?.type === 'identifier' ? this.modules.resolve(ref(call.scope, recvNode)) : undefined;
      if (recvNode && method && !(mod && 'module' in mod)) {
        const recv = sub(recvNode);
        if (typeof recv === 'string') {
          const pos = args.map(a => a.type !== 'keyword_argument' ? sub(a) : undefined);
          if (pos.some(v => v === undefined)) return;
          if ((method === 'lower' || method === 'upper' || method === 'strip') && !pos.length) return method === 'lower' ? recv.toLowerCase() : method === 'upper' ? recv.toUpperCase() : recv.trim();
          if (method === 'split' && pos.length <= 1) {
            const sep = pos[0] ?? null;
            return sep === null ? (recv.trim() ? recv.trim().split(/\s+/) : []) : typeof sep === 'string' && sep !== '' ? recv.split(sep) : undefined;
          }
          return;
        }
      }
    }
    if (fnNode.type === 'identifier' && env.has(fnNode.text)) return;
    const target = this.modules.local(ref(call.scope, fnNode)), fnKey = target && identity(target), body = target?.node.type === 'function_definition' ? field(target.node, 'body') : undefined;
    if (!target || !body || target.node.children[0]?.type === 'async' || seen.has(fnKey!) || depth > 8 || [...descendants(body)].some(n => n.type === 'yield')) return;
    const fnEnv = this.bindParams(target, call, env, out, seen, depth), res = fnEnv && this.execBlock(body, target.scope, fnEnv, out, new Set(seen).add(fnKey!), depth + 1);
    return res === NEXT ? null : res;
  }

  private comp(clauses: PyNode[], body: PyNode, scope: Scope, env: Env, out: GuardAssumption[], seen: Set<string>, depth: number): EvalVal[] | undefined {
    if (!clauses.length) { const v = this.eval(ref(scope, body), env, out, seen, depth + 1); return v === undefined ? undefined : [v]; }
    const [head, ...tail] = clauses;
    if (head.type === 'if_clause') { const c = this.eval(ref(scope, children(head)[0]), env, out, seen, depth + 1); return c === undefined ? undefined : truthy(c) ? this.comp(tail, body, scope, env, out, seen, depth) : []; }
    if (head.type !== 'for_in_clause' || head.text.startsWith('async')) return;
    const left = field(head, 'left'), iter = field(head, 'right') && this.eval(ref(scope, field(head, 'right')!), env, out, seen, depth + 1), items = typeof iter === 'string' ? [...iter] : Array.isArray(iter) ? iter : undefined;
    if (!items || left?.type !== 'identifier') return;
    const acc: EvalVal[] = [];
    for (const item of items) { const got = this.comp(tail, body, scope, new Map(env).set(left.text, item), out, seen, depth); if (!got) return; acc.push(...got); }
    return acc;
  }

  private bindParams(fn: Ref, call: Ref, callerEnv: Env, out: GuardAssumption[], seen: Set<string>, depth: number): Env | undefined {
    const fnEnv: Env = new Map(), rawParams = children(field(fn.node, 'parameters')), args = argumentsOf(call.node);
    if (rawParams.some(p => /^(?:keyword|positional)_separator$|_splat_pattern$/.test(p.type))) return;
    const params = rawParams.map(p => ({ name: p.type === 'identifier' ? p.text : nameOf(p) || children(p).find(c => c.type === 'identifier')?.text, fallback: field(p, 'value') }));
    const posCount = args.filter(a => a.type !== 'keyword_argument').length;
    if (params.some(p => !p.name) || posCount > params.length || args.some(a => a.type === 'keyword_argument' && !params.some(p => p.name === nameOf(a)))) return;
    for (const [i, p] of params.entries()) {
      const kwNode = keyword(call.node, p.name!), actual = i < posCount ? positional(call.node, i) : kwNode;
      if (i < posCount && kwNode) return;
      const val = actual ? this.eval(ref(call.scope, actual), callerEnv, out, seen, depth + 1) : p.fallback ? this.eval(ref(fn.scope, p.fallback), new Map(), out, seen, depth + 1) : undefined;
      if (val === undefined) return; fnEnv.set(p.name!, val);
    }
    return fnEnv;
  }

  private execBlock(block: PyNode, scope: Scope, env: Env, out: GuardAssumption[], seen: Set<string>, depth: number): EvalVal | typeof NEXT | undefined {
    for (const stmt of statements(block)) {
      if (stmt.type === 'pass_statement' || stmt.type === 'expression_statement' && children(stmt)[0]?.type === 'string') continue;
      if (stmt.type === 'return_statement') { const expr = children(stmt)[0]; return expr ? this.eval(ref(scope, expr), env, out, seen, depth + 1) : null; }
      if (stmt.type === 'expression_statement') {
        const a = children(stmt)[0], l = a?.type === 'assignment' ? field(a, 'left') : undefined, r = a?.type === 'assignment' ? field(a, 'right') : undefined;
        const v = l?.type === 'identifier' && r && r.type !== 'assignment' ? this.eval(ref(scope, r), env, out, seen, depth + 1) : undefined;
        if (v === undefined) return; env.set(l!.text, v); continue;
      }
      if (stmt.type !== 'if_statement') return;
      for (const c of [stmt, ...children(stmt).filter(n => /^(?:elif|else)_clause$/.test(n.type))]) {
        const cond = field(c, 'condition'), body = field(c, 'consequence') ?? field(c, 'body');
        if (cond) { const v = this.eval(ref(scope, cond), env, out, seen, depth + 1); if (v === undefined) return; if (!truthy(v)) continue; }
        const res = body ? this.execBlock(body, scope, env, out, seen, depth) : NEXT; if (res !== NEXT) return res; break;
      }
    }
    return NEXT;
  }
}
