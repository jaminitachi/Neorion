import { readFileSync, statSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import type { BackendIssue, Site } from '../BackendTypes';
import { RunEnv } from '../RunEnv';
import {
  argumentsOf, callee, children, definition, descendants, field, keyword, nameOf, positional, statements, stringLiteral, unwrap,
  type PyModule, type PyNode
} from '../treesitter/PySyntax';
import { identity, importBindings, ref, site, type Import, type PyModules, type Ref, type Scope } from './PyModules';

// One assumption a value rests on: an env var or settings field read at its default, rendered as a `# assumes` note.
// An empty list means the value is exact.
export type GuardAssumption = { note: string; at: Site; kind: 'settings' | 'env' | 'config'; summary: string; envFile?: boolean };
export type GuardResult = { value: boolean; text: string; negatedText: string; at: Site; assumptions: GuardAssumption[]; env: boolean; detail: string };
export type Prim = string | number | boolean | null;
// Reports a partial on a list of issues at a site (Registration keeps the module each issue was added from).
export type IssueSink = (issues: BackendIssue[], reason: string, at: Ref) => void;
// Arguments of a call as Python binds them to parameters: positional values in order and keyword values by name.
export type CallArguments = { positional: Ref[]; keywords: Map<string, Ref> };
// A function body scope with its parameters bound, and the arguments its `*args`/`**kwargs` parameters collected.
export type Bound = { scope: Scope; extra: CallArguments; self?: string; star?: string; doubleStar?: string };
// The elements an iterable yields at boot, in order; each element is one ref, or a (key, value) pair for dict.items().
// Each ref is an expression in a bound scope, so names in it resolve as they would when that element is used.
export type Items = { items: Ref[][]; assumptions: GuardAssumption[] };

// A dict value: string keys only (other keys may compare equal across types), in insertion order.
type DictVal = { dict: Map<string, EvalVal> };
// A set value: distinct members, with no order (iteration order is not known statically).
type SetVal = { set: EvalVal[] };
// A tuple: an ordered sequence that never equals a list.
type TupleVal = { tuple: EvalVal[] };
// A list is a JS array.
type EvalVal = Prim | EvalVal[] | DictVal | SetVal | TupleVal;
type Env = Map<string, EvalVal | undefined>;
const NEXT = Symbol('next');
const isDict = (v: EvalVal | undefined): v is DictVal => typeof v === 'object' && v !== null && 'dict' in v;
const isSet = (v: EvalVal | undefined): v is SetVal => typeof v === 'object' && v !== null && 'set' in v;
const isTuple = (v: EvalVal | undefined): v is TupleVal => typeof v === 'object' && v !== null && 'tuple' in v;
// The elements of a list or tuple, in order.
const sequence = (v: EvalVal | undefined): EvalVal[] | undefined => Array.isArray(v) ? v : isTuple(v) ? v.tuple : undefined;
// A container some use may change in place: a list, dict or set, or a tuple holding one.
const isMutable = (v: EvalVal | undefined): boolean => typeof v === 'object' && v !== null && (!isTuple(v) || v.tuple.some(isMutable));
const truthy = (v: EvalVal): boolean => isDict(v) ? v.dict.size > 0 : isSet(v) ? v.set.length > 0 : isTuple(v) ? v.tuple.length > 0 :
  Array.isArray(v) || typeof v === 'string' ? v.length > 0 : typeof v === 'number' ? v !== 0 : !!v;
const pyRepr = (v: EvalVal): string => v === null ? 'None' : typeof v === 'boolean' ? (v ? 'True' : 'False') : typeof v === 'string' ? JSON.stringify(v) :
  Array.isArray(v) ? `[${v.map(pyRepr).join(', ')}]` : isDict(v) ? `{${[...v.dict].map(([k, x]) => `${JSON.stringify(k)}: ${pyRepr(x)}`).join(', ')}}` :
  isSet(v) ? `{${v.set.map(pyRepr).join(', ')}}` : isTuple(v) ? `(${v.tuple.map(pyRepr).join(', ')}${v.tuple.length === 1 ? ',' : ''})` : String(v);
// str() of a value inside an f-string: only scalars are formatted.
const pyStr = (v: EvalVal): string | undefined => typeof v === 'string' ? v : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : undefined) :
  v === null || typeof v === 'boolean' ? pyRepr(v) : undefined;
const pyEq = (a: EvalVal, b: EvalVal): boolean => (typeof a === 'boolean' || typeof a === 'number') && (typeof b === 'boolean' || typeof b === 'number')
  ? Number(a) === Number(b) : Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => pyEq(x, b[i])) :
  isDict(a) && isDict(b) ? a.dict.size === b.dict.size && [...a.dict].every(([k, x]) => b.dict.has(k) && pyEq(x, b.dict.get(k)!)) :
  isSet(a) && isSet(b) ? a.set.length === b.set.length && a.set.every(x => b.set.some(y => pyEq(x, y))) :
  isTuple(a) && isTuple(b) ? pyEq(a.tuple, b.tuple) : a === b;

function pyCmp(op: string, a: EvalVal, b: EvalVal): boolean | undefined {
  if (op === '==' || op === '!=') return (op === '==') === pyEq(a, b);
  if (op === 'is' || op === 'is not') return a === null || typeof a === 'boolean' || b === null || typeof b === 'boolean' ? (op === 'is') === (a === b) : typeof a !== typeof b ? op === 'is not' : undefined;
  if (op === 'in' || op === 'not in') return isDict(b) ? (typeof a === 'string' ? (op === 'in') === b.dict.has(a) : undefined) :
    Array.isArray(b) || isSet(b) || isTuple(b) ? (op === 'in') === (isSet(b) ? b.set : sequence(b)!).some(x => pyEq(a, x)) :
    typeof a === 'string' && typeof b === 'string' ? (op === 'in') === b.includes(a) : undefined;
  if (typeof a === 'object' && a !== null || typeof b === 'object' && b !== null) return;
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

// The sections of an INI file as configparser reads it: option names lowercased, `key = value` / `key: value`,
// continuation lines appended, comments (# ;) on their own line skipped.
function parseIni(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined, last: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:[#;].*)?$/.test(line)) continue;
    const header = /^\[([^\]]+)\]\s*$/.exec(line);
    if (header) { current = sections.get(header[1]) ?? new Map(); sections.set(header[1], current); last = undefined; continue; }
    if (/^\s/.test(line) && current && last !== undefined) { current.set(last, `${current.get(last)}\n${line.trim()}`); continue; }
    const pair = /^([^=:]+?)\s*[=:]\s*(.*)$/.exec(line);
    if (current && pair) { last = pair[1].trim().toLowerCase(); current.set(last, pair[2]); }
  }
  return sections;
}

const joinItems = (parts: Items[]): Items => ({ items: parts.flatMap(part => part.items), assumptions: parts.flatMap(part => part.assumptions) });

// Whether a statement holds a return of its own function (not of a nested definition).
function holdsReturn(node: PyNode): boolean {
  return node.type === 'return_statement' ||
    !['function_definition', 'class_definition', 'decorated_definition', 'lambda'].includes(node.type) && children(node).some(holdsReturn);
}

/** The plain names a `for` target binds (`x`, `a, b`, `(a, b)`), undefined for any other target. */
export function targetNames(left: PyNode | undefined): string[] | undefined {
  const targets = left?.type === 'identifier' ? [left] : left && ['pattern_list', 'tuple_pattern', 'list_pattern'].includes(left.type) ? children(left) : [];
  return targets.length && targets.every(target => target.type === 'identifier') ? targets.map(target => target.text) : undefined;
}

/** Binds loop target names to one element: the element itself, or the parts of a (key, value) pair or of a tuple/list
 * literal element. Undefined when the shapes do not match. */
export function destructure(names: string[], element: Ref[]): Map<string, Ref> | undefined {
  let parts = element;
  if (names.length > 1 && element.length === 1) {
    const node = unwrap(element[0].node);
    if (!node || !['tuple', 'list'].includes(node.type) || children(node).some(part => part.type.endsWith('splat'))) return;
    parts = children(node).map(part => ref(element[0].scope, part));
  }
  if (parts.length !== names.length) return;
  return new Map(names.map((name, index) => [name, parts[index]]));
}

// Whether a use of a container value (a name or attribute reading it, or an expression holding part of it) can
// neither change it in place nor hand it to code that may: a condition, a comparison or membership test, len(), an
// f-string, a bare expression statement, an attribute or keyword name, a parameter name, .count()/.index(); an alias
// (`y = x`) none of whose own uses may. When its elements are not containers (!deep), any read of an element is safe
// too (a subscript load, a loop or comprehension iterable, .get()/.keys()/.values()/.items()/.copy(), a spread);
// with deep, an element read is followed like the value itself. `region` is where an alias's uses are looked for.
function safeUse(node: PyNode, region: PyNode, deep: boolean, allowed: Set<number>, depth = 0): boolean {
  const parent = node.parent;
  if (!parent || allowed.has(node.id)) return true;
  if (depth > 4) return false;
  const up = (n: PyNode) => safeUse(n, region, deep, allowed, depth + 1);
  const element = (n: PyNode) => !deep || up(n);
  switch (parent.type) {
    case 'parenthesized_expression': case 'boolean_operator': return up(parent);
    case 'conditional_expression': return children(parent)[1]?.id === node.id || up(parent);
    case 'attribute': {
      if (field(parent, 'object')?.id !== node.id) return true;
      const method = field(parent, 'attribute')?.text ?? '', call = parent.parent;
      if (call?.type !== 'call' || callee(call)?.id !== parent.id) return false;
      if (/^(?:count|index)$/.test(method)) return true;
      return /^(?:keys|values|items|get|copy)$/.test(method) && element(call);
    }
    case 'subscript': {
      if (field(parent, 'value')?.id !== node.id) return true;
      const target = parent.parent;
      if (target && (/assignment$/.test(target.type) && field(target, 'left')?.id === parent.id || target.type === 'delete_statement')) return false;
      return element(parent);
    }
    case 'keyword_argument': return field(parent, 'name')?.id === node.id;
    case 'parameters': case 'comparison_operator': case 'not_operator': case 'interpolation': case 'expression_statement': return true;
    // An import names a binding, it does not use the value.
    case 'dotted_name': case 'aliased_import': case 'import_from_statement': case 'import_statement': return true;
    case 'if_statement': case 'elif_clause': case 'while_statement': return field(parent, 'condition')?.id === node.id;
    case 'argument_list': return parent.parent?.type === 'call' && callee(parent.parent)?.text === 'len' && argumentsOf(parent.parent).length === 1;
    case 'list_splat': return !deep && !!parent.parent && ['list', 'tuple', 'set'].includes(parent.parent.type);
    case 'assignment': {
      const left = field(parent, 'left');
      if (field(parent, 'right')?.id !== node.id || left?.type !== 'identifier') return false;
      return !mutatingUses(region, isName(left.text), deep, new Set([...allowed, left.id]), depth + 1).length;
    }
    case 'for_statement': case 'for_in_clause': {
      if (field(parent, 'right')?.id !== node.id) return false;
      if (!deep) return true;
      const left = field(parent, 'left'), names = targetNames(left);
      if (!left || !names) return false;
      const own = new Set([...allowed, ...(left.type === 'identifier' ? [left] : children(left)).map(target => target.id)]);
      const body = parent.type === 'for_statement' ? parent : parent.parent ?? parent;
      return names.every(name => !mutatingUses(body, isName(name), deep, own, depth + 1).length);
    }
  }
  // A parameter declaration binds a name; its default value is an alias the function may change.
  return /parameter$/.test(parent.type) && parent.parent?.type === 'parameters' && field(parent, 'value')?.id !== node.id;
}

const isName = (name: string) => (node: PyNode) => node.type === 'identifier' && node.text === name;

// The name a resolved binding is stored under in its own scope: the target of the assignment its value comes from,
// or a definition's name. A re-export (`from m import X as Y`, `m.Y` on a module that imports it) resolves to X's
// binding, whose rebinding and changes are tracked under X, not under the name the reader used.
function bindingName(target: Ref, used: string): string {
  const parent = target.node.parent, left = parent?.type === 'assignment' && field(parent, 'right')?.id === target.node.id ? field(parent, 'left') : undefined;
  if (left?.type === 'identifier') return left.text;
  return /^(?:function|class)_definition$/.test(target.node.type) && nameOf(target.node) || used;
}

// The uses in `region` (nodes isUse accepts) that are not safeUse.
function mutatingUses(region: PyNode, isUse: (node: PyNode) => boolean, deep: boolean, allowed: Set<number>, depth = 0): PyNode[] {
  const found: PyNode[] = [];
  const walk = (node: PyNode) => {
    if (isUse(node)) { if (!safeUse(node, region, deep, allowed, depth)) found.push(node); return; }
    for (const child of node.children) if (child) walk(child);
  };
  walk(region);
  return found;
}

// Whether a use may run before `reader` reads the value: a use in another module or in another function (a body runs
// whenever it is called), one earlier in the same straight-line code, or a later one inside a loop around both.
function runsBefore(use: PyNode, reader: PyNode | undefined): boolean {
  if (!reader || use.tree !== reader.tree) return true;
  const body = (node: PyNode) => { for (let n = node.parent; n; n = n.parent) if (n.type === 'function_definition' || n.type === 'lambda') return n.id; };
  if (body(use) !== body(reader) || use.startIndex < reader.startIndex) return true;
  for (let n = use.parent; n; n = n.parent) {
    if ((n.type === 'for_statement' || n.type === 'while_statement') && n.startIndex <= reader.startIndex && reader.endIndex <= n.endIndex) return true;
  }
  return false;
}

// Whether a value holds a container among its elements (a change to one is a change to the value).
const nested = (v: EvalVal): boolean => (isDict(v) ? [...v.dict.values()] : isSet(v) ? v.set : sequence(v) ?? []).some(isMutable);

function enclosingFunction(node: PyNode): PyNode | undefined {
  for (let n = node.parent; n; n = n.parent) if (n.type === 'function_definition') return n;
}

// Whether `name` is used in `region` other than by a read that cannot change what it holds: an attribute name or a
// keyword name, len(), `in`, an f-string, an iterable of a loop or comprehension, .keys()/.values()/.items(). The
// `allowed` identifiers are the statements replay() already accounted for.
function escapes(region: PyNode, name: string, allowed: Set<number>): boolean {
  const read = (node: PyNode) => {
    const parent = node.parent;
    if (!parent || allowed.has(node.id)) return true;
    if (parent.type === 'attribute' && field(parent, 'attribute')?.id === node.id) return true;
    if (parent.type === 'keyword_argument' && field(parent, 'name')?.id === node.id) return true;
    // A parameter declaration binds, it does not use.
    if (parent.type === 'parameters' || /^(?:default_parameter|typed_default_parameter)$/.test(parent.type) && field(parent, 'name')?.id === node.id ||
        /^(?:typed_parameter|list_splat_pattern|dictionary_splat_pattern)$/.test(parent.type) && parent.parent?.type === 'parameters') return true;
    if (parent.type === 'attribute' && /^(?:keys|values|items)$/.test(field(parent, 'attribute')?.text ?? '') &&
        parent.parent?.type === 'call' && !argumentsOf(parent.parent).length) return true;
    if (parent.type === 'argument_list' && parent.parent?.type === 'call' && callee(parent.parent)?.text === 'len' &&
        argumentsOf(parent.parent).length === 1) return true;
    if (parent.type === 'comparison_operator' && parent.children.some(child => child && /^(?:in|not in)$/.test(child.type))) return true;
    if (parent.type === 'interpolation') return true;
    // A spread copies the items: `[*name]`, `[*(name or [])]`.
    let up: PyNode | null = parent;
    while (up && ['parenthesized_expression', 'boolean_operator'].includes(up.type)) up = up.parent;
    if (up?.type === 'list_splat' && up.parent && ['list', 'tuple'].includes(up.parent.type)) return true;
    return ['for_in_clause', 'for_statement'].includes(parent.type) && field(parent, 'right')?.id === node.id;
  };
  const walk = (node: PyNode): boolean => node.type === 'identifier' ? node.text === name && !read(node) :
    node.children.some(child => !!child && walk(child));
  return walk(region);
}

/**
 * Bounded evaluation work: a step budget for each value asked of BootEval (a guard, an iterable, a constant), within a
 * larger budget per analysis root (a module scan, a launch command), and the factory/helper call stack Registration
 * runs bodies on, with its depth limit. Steps count AST nodes evaluated, so output does not depend on timing. A module
 * scan started inside another (an import) runs on its own budget and hands the outer one back. NEORION_PY_FUEL
 * overrides the per-value budget.
 */
export class Fuel {
  readonly factories = new Set<string>();
  readonly helpers = new Set<string>();
  readonly depth = 8;
  calls = 0;
  private left: number;
  private total: number;
  private nesting = 0;
  private stopped?: Site;
  constructor(private readonly budget = fuelBudget()) { this.left = budget; this.total = budget * 100; }
  /** Starts an analysis root on a full budget; returns the state leave() restores. */
  enter() {
    const saved = { left: this.left, total: this.total, stopped: this.stopped };
    this.left = this.budget; this.total = this.budget * 100; this.stopped = undefined;
    return saved;
  }
  leave(saved: ReturnType<Fuel['enter']>) { this.left = saved.left; this.total = saved.total; this.stopped = saved.stopped; }
  /** Runs one request for a value: the outermost one starts a full per-value budget. */
  run<T>(fn: () => T): T {
    if (this.nesting++ === 0) this.left = this.budget;
    try { return fn(); } finally { this.nesting--; }
  }
  spend(at: Ref): boolean {
    if (this.left > 0 && this.total > 0) { this.left--; this.total--; return true; }
    this.stopped ??= site(at);
    return false;
  }
  /** The site where a budget ran out since the last call, once. */
  exhausted(): Site | undefined {
    const at = this.stopped;
    this.stopped = undefined;
    return at;
  }
}

function fuelBudget() {
  const value = Number(process.env.NEORION_PY_FUEL);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 20000;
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
  // Arguments each bound `*args` parameter collected, by the scope that binds it.
  private readonly starItems = new WeakMap<Scope, Map<string, Ref[]>>();
  readonly fuel = new Fuel();
  // Scopes binding a comprehension target to one element (see comprehension).
  readonly elementScopes = new WeakSet<Scope>();
  // Dataclass field declarations read as exact defaults (see dataField).
  private readonly exactMembers = new WeakSet<PyNode>();
  private wildcardStores?: boolean;
  private readonly storedNames = new Map<string, boolean>();
  // Per module and name, how other modules use it (see elsewhere).
  private readonly foreign = new Map<string, { stored: boolean; uses: PyNode[] }>();
  private readonly texts = new WeakMap<PyModule['tree'], string>();
  private readonly containerUses = new Map<string, PyNode[] | undefined>();
  // The env files (base names) the settings class of a field reads.
  private readonly envFiles = new WeakMap<PyNode, string[]>();
  private readonly allImports = new WeakMap<PyModule['tree'], { name: string; import: Import }[]>();
  constructor(private readonly modules: PyModules, private readonly root: string, private readonly report: IssueSink) {
    this.runEnv = new RunEnv(root);
  }

  /** Evaluates `condition` under defaults/RunEnv, returning undefined when runtime or conflicting. */
  guard(scope: Scope, condition: PyNode | undefined): GuardResult | undefined {
    return this.fuel.run(() => this.guardOf(scope, condition));
  }

  private guardOf(scope: Scope, condition: PyNode | undefined): GuardResult | undefined {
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
    const out: GuardAssumption[] = [], v = value && this.fuel.run(() => this.eval(value, new Map(), out, new Set(), 0));
    return v === undefined || typeof v === 'object' && v !== null || out.length ? undefined : v;
  }

  /** The exact scalar members of a list, tuple or set value (in order for a sequence), with no assumption behind them. */
  members(value: Ref): Prim[] | undefined {
    const out: GuardAssumption[] = [], v = this.fuel.run(() => this.eval(value, new Map(), out, new Set(), 0));
    const list = isSet(v) ? v.set : sequence(v);
    return !list || out.length || list.some(entry => typeof entry === 'object' && entry !== null) ? undefined : list as Prim[];
  }

  /** The scalar value of an attribute read (a settings field or dataclass default, a module constant) with the
   * assumptions it rests on; the env files that may override a settings field are added to issues. */
  attrValue(value: Ref, issues: BackendIssue[]): { value: Prim; assumptions: GuardAssumption[] } | undefined {
    if (unwrap(value.node)?.type !== 'attribute') return;
    const out: GuardAssumption[] = [], found: BackendIssue[] = [], v = this.fuel.run(() => this.evalAttr(value, out, new Set(), 0, found));
    if (v === undefined || typeof v === 'object' && v !== null) return;
    issues.push(...found);
    return { value: v, assumptions: out };
  }

  /** Whether the module-level binding a name or attribute read resolves to may be rebound where its value is not
   * read: by a `global` statement or a second binding in its module, or a store on the module object elsewhere. */
  rebound(value: Ref): boolean {
    const target = this.modules.local(value);
    const left = target?.node.parent?.type === 'assignment' ? field(target.node.parent, 'left') : undefined;
    return !!target && !target.scope.parent && left?.type === 'identifier' &&
      (this.unsafeGlobal(target.scope.module, left.text) || this.elsewhere(target.scope, left.text).stored);
  }

  /** The exact truth of a condition, without assumptions. */
  decided(scope: Scope, condition: PyNode): boolean | undefined {
    const out: GuardAssumption[] = [], v = this.fuel.run(() => this.eval(ref(scope, condition), new Map(), out, new Set(), 0));
    return v === undefined || out.length ? undefined : truthy(v);
  }

  // ---- call binding -------------------------------------------------------------------------------------------------

  /** Binds a call's arguments to a function's parameters, as a scope for its body. With unknown set, every parameter is
   * left unbound (for calls whose *args/**kwargs cannot be matched). A `*name` argument whose items are known is
   * spread into positional arguments; any other splat leaves the call unbound. */
  bind(fn: Ref, call: Ref, unknown = false): Scope | undefined {
    if (unknown) return this.bindArgs({ fn, args: { positional: [], keywords: new Map() }, key: identity(call), unknown: true })?.scope;
    const args = this.callArguments(call);
    return args && this.bindArgs({ fn, args, key: identity(call) })?.scope;
  }

  /** The arguments of a call as Python passes them: positional values in order (`*items` spread when its items are
   * known) and keyword values by name. Undefined for a `**` splat or a spread whose items are not known. */
  callArguments(call: Ref): CallArguments | undefined {
    const result: CallArguments = { positional: [], keywords: new Map() };
    for (const arg of argumentsOf(call.node)) {
      if (arg.type === 'keyword_argument') {
        const value = field(arg, 'value');
        if (value) result.keywords.set(nameOf(arg), ref(call.scope, value));
      } else if (arg.type === 'list_splat') {
        const inner = children(arg)[0], spread = inner && this.items(ref(call.scope, inner));
        if (!spread || spread.assumptions.length || spread.items.some(item => item.length !== 1)) return;
        result.positional.push(...spread.items.map(item => item[0]));
      } else if (arg.type.endsWith('_splat')) return;
      else result.positional.push(ref(call.scope, arg));
    }
    return result;
  }

  /**
   * The one parameter binder: binds arguments to a function's parameters as Python does, for its body scope.
   * Positional-only (`/`) and keyword-only (`*`) markers are honoured; `*args`/`**kwargs` parameters collect the extra
   * arguments (their items are kept for items()); `self`/`cls` is skipped for a method. strict refuses what Python
   * would reject (a missing argument, an unknown keyword, a duplicate); otherwise such arguments are ignored and a
   * missing parameter is unbound. unknown leaves every parameter unbound.
   */
  bindArgs({ fn, args, key, method = false, strict = false, unknown = false }:
    { fn: Ref; args: CallArguments; key: string; method?: boolean; strict?: boolean; unknown?: boolean }): Bound | undefined {
    const matched = this.match(fn, args, { method, strict, unknown });
    if (!matched) return;
    const { bound, extra, self, star, doubleStar } = matched;
    const scope = this.modules.scope(fn.scope.module, fn.node, key + '>' + identity(fn), fn.scope, bound);
    if (star && !unknown) this.starItems.set(scope, new Map([[star, extra.positional]]));
    return { scope, extra, self, star, doubleStar };
  }

  // Python's parameter matching for one call: each parameter's argument (or its default; null when unbound) and the
  // extras `*args`/`**kwargs` collect. bindArgs builds a body scope from it; evalCall binds evaluated values with it.
  private match(fn: Ref, args: CallArguments, { method, strict, unknown }: { method: boolean; strict: boolean; unknown: boolean }) {
    const bound = new Map<string, Ref | null>(), extra: CallArguments = { positional: [], keywords: new Map() };
    const params = children(field(fn.node, 'parameters'));
    let self: string | undefined;
    if (method) {
      const first = params.shift();
      self = first && !first.type.endsWith('_pattern') ? parameterName(first) : undefined;
      if (!self) return;
      bound.set(self, null);
    }
    const named: { name: string; positional: boolean; keyword: boolean; fallback?: PyNode }[] = [];
    let star: string | undefined, doubleStar: string | undefined, keywordOnly = false;
    for (const param of params) {
      // An annotated splat (`*names: str`, `**options: Any`) is a typed_parameter around the splat pattern.
      const splat = param.type === 'typed_parameter' && children(param).find(child => child.type.endsWith('splat_pattern'));
      const kind = splat ? splat.type : param.type;
      if (kind === 'keyword_separator') keywordOnly = true;
      else if (kind === 'positional_separator') for (const entry of named) entry.keyword = false;
      else if (kind === 'list_splat_pattern') { star = parameterName(splat || param); keywordOnly = true; }
      else if (kind === 'dictionary_splat_pattern') doubleStar = parameterName(splat || param);
      else {
        const name = parameterName(param);
        if (!name) return;
        named.push({ name, positional: !keywordOnly, keyword: true, fallback: field(param, 'value') });
      }
    }
    if (!unknown) {
      const positionalParams = named.filter(param => param.positional);
      args.positional.forEach((value, index) => {
        if (index < positionalParams.length) bound.set(positionalParams[index].name, value);
        else extra.positional.push(value);
      });
      if (extra.positional.length && !star && strict) return;
      for (const [name, value] of args.keywords) {
        const param = named.find(entry => entry.name === name && entry.keyword);
        if (param && bound.has(name)) { if (strict) return; continue; }
        if (param) bound.set(name, value);
        else if (doubleStar) extra.keywords.set(name, value);
        else if (strict) return;
      }
    }
    for (const param of named) {
      if (bound.has(param.name)) continue;
      if (strict && !param.fallback) return;
      bound.set(param.name, param.fallback && !unknown ? ref(fn.scope, param.fallback) : null);
    }
    if (star) bound.set(star, null);
    if (doubleStar) bound.set(doubleStar, null);
    return { bound, extra, self, star, doubleStar };
  }

  /** The expression a dependency factory returns: the return its body reaches with every guard on the way decided
   * exactly (no assumption), and the branch of a returned conditional expression decided the same way. */
  returned(fn: Ref, scope: Scope): Ref | undefined {
    const exit = this.exits(fn, scope, true);
    let result = exit && unwrap(exit.value);
    if (result?.type === 'conditional_expression') {
      const [yes, test, no] = children(result);
      const value = test && this.decided(scope, test);
      result = value === undefined ? undefined : value ? yes : no;
    }
    return result && ref(scope, result);
  }

  /**
   * The return statement a function body reaches at the default config: statements run in order, an `if` holding a
   * return takes the clause its guards pick (with their assumptions; exact refuses any), nested definitions are
   * skipped. Undefined when a guard is undecided, a return sits in a loop/with/try/match, or the body falls off its
   * end. Only the choice is made here: the body's effects are left to Registration.
   */
  exits(fn: Ref, scope: Scope, exact = false): { value?: PyNode; statement: PyNode; assumptions: GuardAssumption[] } | undefined {
    if (fn.node.type !== 'function_definition') return;
    const out: GuardAssumption[] = [];
    const walk = (block: PyNode): { value?: PyNode; statement: PyNode } | 'fall' | undefined => {
      for (const stmt of statements(block)) {
        if (stmt.type === 'return_statement') return { value: children(stmt)[0], statement: stmt };
        if (!holdsReturn(stmt)) continue;
        if (stmt.type !== 'if_statement') return;
        let taken: PyNode | undefined;
        for (const clause of [stmt, ...children(stmt).filter(node => /^(?:elif|else)_clause$/.test(node.type))]) {
          const cond = field(clause, 'condition'), body = field(clause, 'consequence') ?? field(clause, 'body');
          if (!cond) { taken = body; break; }
          const guard = this.guard(scope, cond);
          if (!guard || exact && guard.assumptions.length) return;
          out.push(...guard.assumptions);
          if (guard.value) { taken = body; break; }
        }
        const reached = taken ? walk(taken) : 'fall';
        if (reached !== 'fall') return reached;
      }
      return 'fall';
    };
    const body = field(fn.node, 'body'), reached = body && walk(body);
    return reached && reached !== 'fall' ? { ...reached, assumptions: out } : undefined;
  }

  // ---- iterables ----------------------------------------------------------------------------------------------------

  /**
   * The elements an iterable yields when a boot statement (`at`: a `for` loop, a return, a call) reads it:
   * - list/tuple literals (with `*spread` of known iterables), dict literals with distinct string keys and their
   *   .keys()/.values()/.items() views, `a + b`, list(x)/tuple(x), a conditional expression decided at the defaults;
   * - a name: its straight-line build-up before `at` in the block that binds it (`= [...]`, `.append(x)`,
   *   `.extend(xs)`, `+= xs`, `.insert(0|len(name), x)`), when every other use of the name there is a read;
   *   a `*args` parameter's collected arguments; a parameter bound to a known iterable;
   * - a call of a local function or of a method of a project class instance, through the return it reaches;
   * - a list comprehension / generator over a known iterable, its `if` clauses decided per element.
   * Anything else (sets, unknown calls, a name changed elsewhere, more than 64 elements, out of fuel) is undefined.
   */
  items(value: Ref, at?: PyNode, mode?: 'keys' | 'values' | 'items', depth = 0): Items | undefined {
    return this.fuel.run(() => this.itemsAt(value, at, mode, depth));
  }

  private itemsAt(value: Ref, at: PyNode | undefined, mode: 'keys' | 'values' | 'items' | undefined, depth: number): Items | undefined {
    const node = unwrap(value.node);
    if (!node || depth > 12 || !this.fuel.spend(value)) return;
    const { scope } = value, got = this.itemsOf(node, scope, value, at, mode, depth);
    return got && got.items.length <= 64 ? got : undefined;
  }

  private itemsOf(node: PyNode, scope: Scope, value: Ref, at: PyNode | undefined, mode: 'keys' | 'values' | 'items' | undefined, depth: number): Items | undefined {
    const sub = (n: PyNode | undefined, m?: 'keys' | 'values' | 'items') => n ? this.items(ref(scope, n), at, m, depth + 1) : undefined;
    switch (node.type) {
      case 'list': case 'tuple': {
        if (mode) return;
        const parts: Items[] = [];
        for (const child of children(node)) {
          if (child.type === 'list_splat') {
            const got = sub(children(child)[0]);
            if (!got || got.items.some(item => item.length !== 1)) return;
            parts.push(got);
          } else if (child.type.endsWith('_splat')) return;
          else parts.push({ items: [[ref(scope, child)]], assumptions: [] });
        }
        return joinItems(parts);
      }
      case 'dictionary': {
        // Keys that may compare equal collapse into one entry: only distinct string literal keys are read.
        const entries = children(node);
        const keys = entries.map(entry => entry.type === 'pair' ? stringLiteral(field(entry, 'key')) : undefined);
        if (keys.some(key => key === undefined || key.includes('\\')) || new Set(keys).size !== keys.length) return;
        return { items: entries.map(pair => {
          const key = ref(scope, field(pair, 'key')!), item = ref(scope, field(pair, 'value')!);
          return mode === 'items' ? [key, item] : mode === 'values' ? [item] : [key];
        }), assumptions: [] };
      }
      case 'binary_operator': {
        if (mode || field(node, 'operator')?.type !== '+') return;
        const left = sub(field(node, 'left')), right = left && sub(field(node, 'right'));
        return right && joinItems([left!, right]);
      }
      case 'boolean_operator': {
        // `name or []`: the right side when the left is exactly None (the evaluator refuses a name that may be rebound
        // or changed) or empty.
        if (mode || field(node, 'operator')?.type !== 'or') return;
        const left = field(node, 'left');
        if (left && this.prim(ref(scope, left)) === null) return sub(field(node, 'right'));
        // An empty left side hands over to the right one, and its assumptions with it.
        const got = sub(left);
        if (!got || got.items.length) return got;
        const right = sub(field(node, 'right'));
        return right && joinItems([got, right]);
      }
      case 'conditional_expression': {
        const [yes, test, no] = children(node), guard = test && this.guard(scope, test);
        const got = guard && sub(guard.value ? yes : no, mode);
        return got && { items: got.items, assumptions: [...guard!.assumptions, ...got.assumptions] };
      }
      case 'list_comprehension': case 'generator_expression': return mode ? undefined : this.comprehension(node, scope, value, at, depth);
      case 'call': return this.callItems(node, scope, value, at, mode, depth);
      case 'identifier': return this.nameItems(node, scope, at, mode, depth);
    }
  }

  private comprehension(node: PyNode, scope: Scope, value: Ref, at: PyNode | undefined, depth: number): Items | undefined {
    const body = field(node, 'body'), [head, ...rest] = children(node).slice(1);
    if (!body || head?.type !== 'for_in_clause' || head.text.startsWith('async') || rest.some(clause => clause.type !== 'if_clause')) return;
    const names = targetNames(field(head, 'left')), source = field(head, 'right');
    const elements = names && source && this.items(ref(scope, source), at, undefined, depth + 1);
    if (!elements) return;
    const result: Items = { items: [], assumptions: [...elements.assumptions] };
    for (const [index, element] of elements.items.entries()) {
      const bound = destructure(names!, element);
      if (!bound) return;
      const inner = this.modules.scope(scope.module, node, `${identity(value)}#comp[${index}]`, scope, bound);
      this.elementScopes.add(inner);
      let kept = true;
      for (const clause of rest) {
        const guard = this.guard(inner, children(clause)[0]);
        if (!guard) return;
        result.assumptions.push(...guard.assumptions);
        if (!guard.value) { kept = false; break; }
      }
      if (kept) result.items.push([ref(inner, body)]);
    }
    return result;
  }

  private callItems(node: PyNode, scope: Scope, value: Ref, at: PyNode | undefined, mode: 'keys' | 'values' | 'items' | undefined, depth: number): Items | undefined {
    const fn = callee(node), args = argumentsOf(node);
    if (!fn) return;
    if (fn.type === 'attribute') {
      const method = field(fn, 'attribute')?.text ?? '', object = field(fn, 'object');
      if (!object) return;
      if (/^(?:keys|values|items)$/.test(method)) {
        return !args.length && !mode ? this.items(ref(scope, object), at, method as 'keys' | 'values' | 'items', depth + 1) : undefined;
      }
      // A method of a project class instance (`Manager().middleware()`, `mgr = Manager(); mgr.middleware()`), found on
      // a class chain that is fully resolved and has no dynamic attribute hook.
      const receiver = this.modules.local(ref(scope, object)), cls = receiver?.node.type === 'call' && callee(receiver.node) &&
        this.modules.local(ref(receiver.scope, callee(receiver.node)!));
      if (!cls || cls.node.type !== 'class_definition' || !this.plainClass(cls)) return;
      const member = classMember(this.modules, cls, method);
      return member?.node.type === 'function_definition' ? this.returnItems(member, value, true, mode, depth) : undefined;
    }
    if (fn.type === 'identifier' && /^(?:list|tuple)$/.test(fn.text) && this.builtin(scope, fn.text)) {
      return args.length === 1 && args[0].type !== 'keyword_argument' && !args[0].type.endsWith('_splat') && !mode ?
        this.items(ref(scope, args[0]), at, undefined, depth + 1) : undefined;
    }
    const target = this.modules.local(ref(scope, fn));
    return target?.node.type === 'function_definition' ? this.returnItems(target, value, false, mode, depth) : undefined;
  }

  // The items a call of a local function or method returns: through the return its body reaches for these arguments.
  private returnItems(fn: Ref, call: Ref, method: boolean, mode: 'keys' | 'values' | 'items' | undefined, depth: number): Items | undefined {
    const body = field(fn.node, 'body');
    if (!body || fn.node.children[0]?.type === 'async' || [...descendants(body)].some(node => node.type === 'yield') ||
        !this.plainDecorators(fn.node) || this.fuel.calls >= 8) return;
    const args = this.callArguments(call), bound = args && this.bindArgs({ fn, args, key: identity(call), method });
    const exit = bound && this.exits(fn, bound.scope);
    if (!exit?.value) return;
    this.fuel.calls++;
    try {
      const got = this.items(ref(bound!.scope, exit.value), exit.statement, mode, depth + 1);
      return got && { items: got.items, assumptions: [...exit.assumptions, ...got.assumptions] };
    } finally { this.fuel.calls--; }
  }

  // A name's items at `at`: a `*args` parameter, a parameter bound to a known iterable, or the straight-line build-up of
  // the block that binds it (the enclosing function, else the module), when every other use of it there is a read.
  private nameItems(node: PyNode, scope: Scope, at: PyNode | undefined, mode: 'keys' | 'values' | 'items' | undefined, depth: number): Items | undefined {
    const name = node.text;
    for (let s: Scope | undefined = scope; s; s = s.parent) {
      if (s.args?.has(name)) {
        const fn = this.owner(node, name);
        // An iteration or comprehension scope binds its target to one element.
        if (!fn) { const bound = s.args.get(name); return bound ? this.items(bound, undefined, mode, depth + 1) : undefined; }
        const star = this.starItems.get(s)?.get(name), bound = s.args.get(name);
        const initial = star ? { items: star.map(item => [item]), assumptions: [] } : bound ? this.items(bound, undefined, undefined, depth + 1) : undefined;
        return initial && this.replay(name, node, field(fn.fn, 'body')!, fn.fn, s, at ?? node, initial, mode, depth);
      }
      if (s.locals.has(name)) {
        const fn = s.parent ? enclosingFunction(node) : undefined;
        if (s.parent && !fn) return;
        // Module code reads a module-level name at its own position. A function may be called at any point of the
        // module run: it reads the whole build-up, which must be done before any statement that may call it.
        const container = fn ? field(fn, 'body')! : s.module.tree.rootNode, region = fn ?? s.module.tree.rootNode;
        const deferred = !fn && !!enclosingFunction(at ?? node);
        if (!fn && this.changedElsewhere(s, name, node)) return;
        return this.replay(name, node, container, region, s, deferred ? undefined : at ?? node, undefined, mode, depth, deferred);
      }
      if (s.imports.has(name)) {
        const resolved = this.modules.resolve(ref(s, node));
        if (!resolved || !('node' in resolved) || resolved.scope.parent) return;
        const module = resolved.scope, member = bindingName(resolved, s.imports.get(name)!.member ?? name);
        if (!module.locals.has(member) || this.changedElsewhere(module, member, node)) return;
        return this.replay(member, node, module.module.tree.rootNode, module.module.tree.rootNode, module, undefined, undefined, mode, depth,
          !!enclosingFunction(at ?? node));
      }
    }
  }

  // Replays the top-level statements of `container` before `at` (all of them without `at`) that build `name`. `reader`
  // is the read being answered: it is the one use that may hand the value on. With deferred (a function reads the name
  // at a call we do not place), a build-up statement after one that may call project code is refused.
  private replay(name: string, reader: PyNode, container: PyNode, region: PyNode, scope: Scope, at: PyNode | undefined, initial: Items | undefined,
    mode: 'keys' | 'values' | 'items' | undefined, depth: number, deferred = false): Items | undefined {
    let current = initial, dictionary: PyNode | undefined, called = false;
    const allowed = new Set<number>([reader.id]);
    const sub = (n: PyNode | undefined, statement: PyNode) => n ? this.items(ref(scope, n), statement, undefined, depth + 1) : undefined;
    for (const statement of statements(container)) {
      if (at && statement.startIndex >= at.startIndex) break;
      const late = called;
      if (deferred && !called) called = this.mayCallProject(scope, statement, name);
      const node = statement.type === 'expression_statement' ? children(statement)[0] : undefined;
      const left = node && /assignment$/.test(node.type) ? field(node, 'left') : undefined;
      if (left?.type === 'identifier' && left.text === name) {
        if (late) return;
        const right = field(node!, 'right');
        const more = right?.type !== 'assignment' ? sub(right, statement) : undefined;
        if (!more) return;
        if (node!.type === 'assignment') { current = more; dictionary = unwrap(right)?.type === 'dictionary' ? right : undefined; }
        else if (field(node!, 'operator')?.type === '+=' && current) current = joinItems([current, more]);
        else return;
        allowed.add(left.id);
        continue;
      }
      const fn = node?.type === 'call' ? callee(node) : undefined, object = field(fn, 'object');
      if (object?.type !== 'identifier' || object.text !== name) continue;
      const method = field(fn, 'attribute')?.text, args = argumentsOf(node!);
      if (!current || late || args.some(arg => arg.type === 'keyword_argument' || arg.type.endsWith('_splat'))) return;
      if (method === 'append' && args.length === 1) current = joinItems([current, { items: [[ref(scope, args[0])]], assumptions: [] }]);
      else if (method === 'extend' && args.length === 1) {
        const more = sub(args[0], statement);
        if (!more) return;
        current = joinItems([current, more]);
      } else if (method === 'insert' && args.length === 2) {
        const index = unwrap(args[0]), entry = { items: [[ref(scope, args[1])]], assumptions: [] };
        const end = index?.type === 'call' && callee(index)?.text === 'len' && argumentsOf(index).length === 1 && argumentsOf(index)[0].text === name;
        if (index?.text === '0') current = joinItems([entry, current]);
        else if (end) current = joinItems([current, entry]);
        else return;
      } else return;
      allowed.add(object.id);
      dictionary = undefined;
    }
    if (!current || escapes(region, name, allowed)) return;
    // A dict view of a name bound to a dict literal is read from that literal (a built-up dict is not replayed).
    return !mode ? current : dictionary && this.items(ref(scope, dictionary), undefined, mode, depth + 1);
  }

  // Whether a top-level statement may run project code: a call outside nested function bodies whose callee is not
  // a library name or a builtin (a decorator or a default value runs at definition). The build-up call of `name`
  // itself (`name.append(...)`) does not count; calls in its arguments do.
  private mayCallProject(scope: Scope, statement: PyNode, name: string): boolean {
    const walk = (node: PyNode): boolean => {
      if (node.type === 'lambda') return false;
      if (node.type === 'function_definition') return [field(node, 'parameters'), field(node, 'return_type')].some(part => !!part && walk(part));
      if (node.type === 'call') {
        const fn = callee(node), own = fn?.type === 'attribute' && field(fn, 'object')?.type === 'identifier' && field(fn, 'object')!.text === name;
        const library = fn && (fn.type === 'identifier' && this.builtin(scope, fn.text) || this.modules.external(ref(scope, fn)) !== undefined);
        if (!own && !library) return true;
      }
      return children(node).some(walk);
    };
    return walk(statement);
  }

  // Uses of a module-level name from other modules: a name imported from it (under any alias, or by `*`), an
  // attribute of the module object (`registry.NAME`), getattr(x, "NAME"). stored: another module rebinds it on the
  // module object (`registry.NAME = x`, `registry.NAME += x`, `del registry.NAME`, setattr(x, "NAME", ...)). By name and
  // syntax, so it errs toward "used". Per name on first use: only sources that contain the name are walked.
  private elsewhere(module: Scope, name: string): { stored: boolean; uses: PyNode[] } {
    const key = `${module.module.file}:${name}`;
    let found = this.foreign.get(key);
    if (found) return found;
    found = { stored: false, uses: [] };
    for (const other of this.modules.modules.values()) {
      if (other === module || !this.text(other).includes(name)) continue;
      const bindings = this.importsOf(other);
      const aliases = new Set(bindings.filter(entry => entry.import.member === name || entry.name === '*').map(entry => entry.name === '*' ? name : entry.name));
      const walk = (node: PyNode) => {
        if (node.type === 'identifier' && aliases.has(node.text)) { found!.uses.push(node); return; }
        if (node.type === 'attribute' && field(node, 'attribute')?.text === name) {
          const object = field(node, 'object');
          if (object && this.importedModules(other, object, bindings).includes(module)) {
            const parent = node.parent;
            if (parent && (/assignment$/.test(parent.type) && field(parent, 'left')?.id === node.id || parent.type === 'delete_statement')) found!.stored = true;
            else found!.uses.push(node);
            return;
          }
        }
        if (node.type === 'call' && /^(?:get|set|del)attr$/.test(callee(node)?.text ?? '') && stringLiteral(positional(node, 1)) === name) {
          if (callee(node)!.text === 'getattr') found!.uses.push(node);
          else found!.stored = true;
        }
        for (const child of node.children) if (child) walk(child);
      };
      walk(other.module.tree.rootNode);
    }
    this.foreign.set(key, found);
    return found;
  }

  // Every import binding of a module, wherever it runs (see importBindings).
  private importsOf(scope: Scope) {
    let found = this.allImports.get(scope.module.tree);
    if (!found) this.allImports.set(scope.module.tree, found = importBindings(scope.module.tree));
    return found;
  }

  // The project modules an expression in `other` (`registry`, `app.registry`) may name: through the module's own
  // scope, and through each import binding of its root name anywhere in the module (a lazy or conditional import
  // binds it only where it runs).
  private importedModules(other: Scope, object: PyNode, bindings: { name: string; import: Import }[]): Scope[] {
    let root: PyNode | undefined = object;
    while (root?.type === 'attribute') root = field(root, 'object');
    const scopes = [other, ...root?.type !== 'identifier' ? [] : bindings.filter(entry => entry.name === root!.text).map((entry, index): Scope =>
      ({ key: `${other.key}#import${index}`, module: other.module, imports: new Map([[entry.name, entry.import]]), locals: new Map() }))];
    return scopes.flatMap(scope => { const target = this.modules.resolve(ref(scope, object)); return target && 'module' in target ? [target.module] : []; });
  }

  // Whether another module may rebind a module-level name, or change the container it holds before `reader` reads it.
  private changedElsewhere(module: Scope, name: string, reader: PyNode | undefined, deep = false): boolean {
    const { stored, uses } = this.elsewhere(module, name);
    return stored || uses.some(use => use.id !== reader?.id && !safeUse(use, use.tree.rootNode, deep, new Set()) && runsBefore(use, reader));
  }

  // A module's source text, read once (crossing into tree-sitter for a big file is not free).
  private text(scope: Scope): string {
    let text = this.texts.get(scope.module.tree);
    if (text === undefined) this.texts.set(scope.module.tree, text = scope.module.tree.rootNode.text);
    return text;
  }

  private builtin(scope: Scope, name: string) {
    for (let s: Scope | undefined = scope; s; s = s.parent) if (s.locals.has(name) || s.imports.has(name) || s.args?.has(name)) return false;
    return true;
  }

  // A class whose own chain is fully resolved project classes (or `object`) and defines no dynamic attribute hook.
  private plainClass(cls: Ref, depth = 0): boolean {
    if (depth > 8 || ['__getattr__', '__getattribute__'].some(name => this.modules.scope(cls.scope.module, cls.node, identity(cls), cls.scope).locals.has(name))) return false;
    return children(field(cls.node, 'superclasses')).every(base => {
      if (base.type === 'keyword_argument') return false;
      if (base.type === 'identifier' && base.text === 'object' && this.builtin(cls.scope, 'object')) return true;
      const parent = this.modules.local(ref(cls.scope, base));
      return parent?.node.type === 'class_definition' && this.plainClass(parent, depth + 1);
    });
  }

  // A function either undecorated or only cached with functools (`@lru_cache`, `@cache`): its body is what a call runs.
  private plainDecorators(fn: PyNode) {
    return fn.parent?.type !== 'decorated_definition' || children(fn.parent).filter(node => node.type === 'decorator').every(decorator => {
      const expression = unwrap(children(decorator)[0]), target = expression?.type === 'call' ? callee(expression) : expression;
      return /^(?:(?:functools\.)?(?:lru_cache|cache))$/.test(target?.text ?? '');
    });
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
      if (overridesSettings(receiver.node) || this.settingsTouched(target, name)) return;
      return this.settingsMember(target, receiver, name, issues);
    }
    if (target?.node.type === 'class_definition' && this.dataClass(target)) return this.dataField(target, receiver, name);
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
      if (candidates.every(candidate => candidate.node === cls.node)) return this.settingsTouched(cls, name) ? undefined : this.settingsMember(cls, receiver, name, issues);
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

  // A local settings class (or base) that may set field `name` at construction: an __init__ (or post-init hook); a
  // root/model validator whose body may write that field; a field validator naming it (or "*"). BaseSettings
  // validates defaults (pydantic v1 Config.validate_all = True, pydantic-settings validate_default=True), so a field
  // validator runs on the default too, unless the class turns that off.
  private settingsTouched(cls: Ref, name: string, seen = new Set<string>()): boolean {
    if (seen.has(identity(cls)) || seen.size >= 12) return seen.size >= 12;
    seen.add(identity(cls));
    const skipsDefaults = /\b(?:validate_default|validate_all)\s*[=:]\s*False\b|["'](?:validate_default|validate_all)["']\s*:\s*False\b/.test(cls.node.text);
    const sets = (statement: PyNode) => children(statement).filter(node => node.type === 'decorator').some(decorator => {
      if (/(?:root|model)_validator\b/.test(decorator.text)) return this.writesField(definition(statement), name);
      if (!/validator\b/.test(decorator.text) || ![...descendants(decorator)].some(arg => ['*', name].includes(stringLiteral(arg) ?? ''))) return false;
      return !skipsDefaults || /\b(?:always|validate_default)\s*=\s*True\b/.test(decorator.text);
    });
    const touches = statements(cls.node).some(statement => /^(?:__init__|__post_init__|__attrs_post_init__|model_post_init)$/.test(nameOf(definition(statement))) ||
      statement.type === 'decorated_definition' && sets(statement));
    return touches || children(field(cls.node, 'superclasses')).some(base => {
      if (base.type === 'keyword_argument') return false;
      const parent = this.modules.resolve(ref(cls.scope, base));
      // A base outside the project other than pydantic's own may set fields at construction.
      if (parent && 'external' in parent) return !/^pydantic(?:_settings|\.env_settings|\.main)?\.(?:BaseSettings|BaseModel)$/.test(parent.external);
      return !parent || !('node' in parent) || parent.node.type !== 'class_definition' || this.settingsTouched(parent, name, seen);
    });
  }

  // Whether a validator body may write field `name`: an attribute store of it (`self.name = `), its name as a string
  // anywhere (`values["name"] = `, `data.update(name=...)` is matched below), or a write whose field is not literal
  // (setattr with a computed name, a subscript store with a computed key, update(), __dict__), or a return of anything
  // but one of its parameters (`return values`, `return self`): a new object may hold any field value.
  private writesField(fn: PyNode, name: string): boolean {
    const text = fn.text, params = children(field(fn, 'parameters')).map(parameterName);
    if ([...descendants(field(fn, 'body') ?? fn)].some(node => node.type === 'return_statement' &&
        (value => !value || value.type !== 'identifier' || !params.includes(value.text))(unwrap(children(node)[0])))) return true;
    return new RegExp(String.raw`\.\s*${name}\s*(?:[-+*/|&%^@]|\/\/|\*\*|<<|>>)?=(?!=)|["']${name}["']|\b${name}\s*=(?!=)`).test(text) ||
      /\bsetattr\s*\([^,]*,\s*(?!["'])|\[\s*(?!["'])[^\]\n]*\]\s*=(?!=)|\.\s*(?:update|setdefault|__setitem__)\s*\(|__dict__/.test(text);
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
      const member = classMember(this.modules, cls, name);
      if (member) this.envFiles.set(member.node, files.map(file => posix.basename(stringLiteral(file) ?? '*')));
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
    if (/^(?:dataclasses\.field|attr\.ib|attr\.attrib|attrs\.field)$/.test(this.modules.constructorName(member) ?? '')) {
      const value = keyword(member.node, 'default');
      return value && !keyword(member.node, 'default_factory') && !keyword(member.node, 'factory') ? ref(member.scope, value) : undefined;
    }
    if (!/^pydantic(?:\.fields)?\.Field$/.test(this.modules.constructorName(member) ?? '') || keyword(member.node, 'default_factory') ||
        argumentsOf(member.node).some(arg => arg.type.endsWith('_splat'))) return;
    const value = positional(member.node) ?? keyword(member.node, 'default');
    return value && value.type !== 'ellipsis' ? ref(member.scope, value) : undefined;
  }

  // A @dataclass / attrs class: its fields default to the values the class body declares.
  private dataClass(cls: Ref): boolean {
    const marks = cls.node.parent?.type === 'decorated_definition' ? children(cls.node.parent).filter(node => node.type === 'decorator') : [];
    return marks.some(mark => {
      const expression = unwrap(children(mark)[0]), target = expression?.type === 'call' ? callee(expression) : expression;
      return /^(?:dataclasses\.dataclass|attr\.s|attr\.attrs|attr\.define|attrs\.define|attrs\.frozen|attr\.frozen)$/.test(this.modules.external(target && ref(cls.scope, target)) ?? '');
    });
  }

  // The declared default of a dataclass field read on an instance built without arguments, when nothing can have set
  // it since: no __init__/__post_init__ (or attrs hook) in the class or a base, every base a plain dataclass, and no
  // attribute store or setattr of that name anywhere in the project. The default is then exact, not assumed.
  private dataField(cls: Ref, receiver: Ref, name: string): Ref | undefined {
    if (argumentsOf(receiver.node).length || this.settingsTouched(cls, name) || this.attributeStored(name)) return;
    const bases = children(field(cls.node, 'superclasses'));
    if (bases.some(base => { const parent = this.modules.local(ref(cls.scope, base)); return parent?.node.type !== 'class_definition' || !this.dataClass(parent); })) return;
    const member = classMember(this.modules, cls, name);
    if (!member || member.node.type === 'function_definition' || member.node.type === 'class_definition') return;
    this.exactMembers.add(member.node);
    return member;
  }

  // Whether an attribute of this name may be stored anywhere in the indexed project (`x.name = `, `x.name += `,
  // setattr(x, "name", ...)), or any attribute may be (a setattr whose name is not a literal, object.__setattr__, an
  // instance __dict__, vars(x).update / vars(x)[k] =). Per name on first use: only sources that contain it are matched.
  private attributeStored(name: string): boolean {
    if (this.wildcardStores === undefined) {
      this.wildcardStores = [...this.modules.modules.values()].some(scope => {
        const text = this.text(scope);
        if (text.includes('setattr') && [...text.matchAll(/\bsetattr\s*\([^,]*,\s*(?:(["'])([A-Za-z_]\w*)\1)?/g)].some(match => !match[2])) return true;
        return (text.includes('__setattr__') || text.includes('__dict__') || text.includes('vars')) &&
          /__setattr__\s*\(|__dict__|\bvars\s*\([^)]*\)\s*(?:\.\s*update|\[)/.test(text);
      });
    }
    if (this.wildcardStores) return true;
    let stored = this.storedNames.get(name);
    if (stored === undefined) {
      const store = new RegExp(`[\\w)\\]][ \\t]*\\.[ \\t]*${name}[ \\t]*(?:[-+*/|&%^@]|//|\\*\\*|<<|>>)?=(?!=)|\\bsetattr\\s*\\([^,]*,\\s*(["'])${name}\\1`);
      stored = [...this.modules.modules.values()].some(scope => { const text = this.text(scope); return text.includes(name) && store.test(text); });
      this.storedNames.set(name, stored);
    }
    return stored;
  }

  // An f-string of literal parts and interpolations without conversion or format spec.
  private formatted(node: PyNode, sub: (n?: PyNode) => EvalVal | undefined): string | undefined {
    const parts = children(node);
    if (!/^[fF]['"]{1,3}$/.test(parts[0]?.text ?? '') || parts.at(-1)?.type !== 'string_end') return;
    let text = '';
    for (const part of parts.slice(1, -1)) {
      if (part.type === 'string_content' && !part.namedChildCount) {
        if (part.text.includes('\\') || /[{}]/.test(part.text)) return;
        text += part.text;
        continue;
      }
      if (part.type !== 'interpolation' || part.childCount !== 3 || part.namedChildCount !== 1) return;
      const value = sub(children(part)[0]), shown = value === undefined ? undefined : pyStr(value);
      if (shown === undefined) return;
      text += shown;
    }
    return text;
  }

  // configparser reads (`config.getboolean("app", "debug", fallback=False)`): NEXT when the call is not one. The value
  // comes from the config files the parser reads, when every one is a literal path; a key in none of them takes the
  // fallback. Undefined when the parser may hold anything else (defaults=, read_dict/read_string/set, a subscript
  // store, a project subclass, a path that is not literal or not in the project), or there is no fallback.
  private configRead(call: Ref, fnNode: PyNode, out: GuardAssumption[], sub: (n?: PyNode) => EvalVal | undefined): EvalVal | undefined | typeof NEXT {
    const method = fnNode.type === 'attribute' ? field(fnNode, 'attribute')?.text ?? '' : '';
    const object = field(fnNode, 'object');
    if (!/^(?:get|getboolean|getint|getfloat)$/.test(method) || !object) return NEXT;
    const parser = this.configParser(ref(call.scope, object), call.node);
    if (parser === undefined) return NEXT;
    const section = sub(positional(call.node) ?? keyword(call.node, 'section')), option = sub(positional(call.node, 1) ?? keyword(call.node, 'option'));
    const fallbackNode = keyword(call.node, 'fallback');
    if (!parser || typeof section !== 'string' || typeof option !== 'string' || !fallbackNode || positional(call.node, 2) ||
        argumentsOf(call.node).some(arg => arg.type === 'keyword_argument' && !['section', 'option', 'fallback'].includes(nameOf(arg)))) return;
    const found = parser.lookup(section, option);
    if (found === undefined) return;
    const at = site(call);
    if (found === 'absent') {
      const fallback = sub(fallbackNode);
      if (fallback === undefined) return;
      const files = parser.files.length ? parser.files.join(', ') : 'no file read';
      out.push({ note: `# assumes [${section}] ${option} absent from config files (${files}) -> fallback ${pyRepr(fallback)} (${at.file}:${at.line})`,
        at, kind: 'config', summary: `[${section}] ${option} -> ${pyRepr(fallback)}` });
      return fallback;
    }
    const raw = found.value.trim();
    const value: EvalVal | undefined = method === 'getboolean' ? (/^(?:1|yes|true|on)$/i.test(raw) ? true : /^(?:0|no|false|off)$/i.test(raw) ? false : undefined) :
      method === 'getint' ? (/^[-+]?\d+$/.test(raw) ? Number(raw) : undefined) : method === 'getfloat' ? (/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(raw) ? Number(raw) : undefined) :
      raw.includes('%') ? undefined : raw;
    if (value === undefined) return;
    out.push({ note: `# assumes [${section}] ${option}=${pyRepr(value)} (${found.file}; deployed config may differ)`, at, kind: 'config', summary: `[${section}] ${option}=${pyRepr(value)}` });
    return value;
  }

  // The configparser.ConfigParser a receiver is: undefined when it is not one, null when its contents are not known.
  // Its contents are known when it is built at module level and every use of it is a read, except `read(<literal
  // paths>)` statements at module top level. Module code at `reader` sees the reads before it; a function sees them
  // all, so none may come after a statement that may call project code. Other modules may only read it.
  private configParser(receiver: Ref, reader: PyNode): { files: string[]; lookup(section: string, option: string): { value: string; file: string } | 'absent' | undefined } | null | undefined {
    const resolved = this.modules.local(receiver);
    if (resolved?.node.type !== 'call') return;
    const name = this.modules.constructorName(resolved) ?? '';
    const target = callee(resolved.node) && this.modules.local(ref(resolved.scope, callee(resolved.node)!));
    if (!/^configparser\.(?:Raw|Safe)?ConfigParser$/.test(name)) {
      // A project subclass may override the readers.
      const derives = target?.node.type === 'class_definition' && children(field(target.node, 'superclasses')).some(base =>
        /^configparser\./.test(this.modules.external(ref(target.scope, base)) ?? ''));
      return derives ? null : undefined;
    }
    if (argumentsOf(resolved.node).some(arg => arg.type !== 'keyword_argument' || !['interpolation', 'strict', 'allow_no_value'].includes(nameOf(arg)))) return null;
    const assignment = resolved.node.parent, left = assignment?.type === 'assignment' ? field(assignment, 'left') : undefined;
    if (left?.type !== 'identifier' || resolved.scope.parent || assignment?.parent?.type !== 'expression_statement' ||
        assignment.parent.parent?.id !== resolved.scope.module.tree.rootNode.id) return null;
    const binding = left.text, module = resolved.scope.module, root = module.tree.rootNode;
    const readers = /^(?:get|getboolean|getint|getfloat|has_section|has_option|sections|options|items|defaults)$/;
    // Every use of the parser in its module.
    const reads: { at: PyNode; paths: string[] }[] = [];
    for (const use of root.descendantsOfType('identifier')) {
      if (use?.text !== binding || use.id === left.id) continue;
      const parent = use.parent, member = parent?.type === 'attribute' && field(parent, 'object')?.id === use.id ? field(parent, 'attribute')?.text : undefined;
      const call = member && parent!.parent?.type === 'call' && callee(parent!.parent)?.id === parent!.id ? parent!.parent : undefined;
      if (parent?.type === 'attribute' && field(parent, 'attribute')?.id === use.id) continue;
      if (parent?.type === 'subscript' && field(parent, 'value')?.id === use.id) {
        // `config["web"]` is a live section proxy and `config["web"]["key"]` an option: a store or delete through
        // either changes the parser. An option value read is a string; a section read must not hand the proxy on.
        let top = parent;
        while (top.parent?.type === 'subscript' && field(top.parent, 'value')?.id === top.id) top = top.parent;
        const at = top.parent;
        if (!at || /assignment$/.test(at.type) && field(at, 'left')?.id === top.id || /^(?:delete_statement|pattern_list|tuple_pattern|list_pattern)$/.test(at.type)) return null;
        if (top.id !== parent.id) continue;
        const method = at.type === 'attribute' && field(at, 'object')?.id === top.id ? field(at, 'attribute')?.text : undefined;
        if (method && readers.test(method) && at.parent?.type === 'call' && callee(at.parent)?.id === at.id) continue;
        if (safeUse(top, root, false, new Set())) continue;
        return null;
      }
      if (call && readers.test(member!)) continue;
      // A read of literal files, as its own top-level statement of the module.
      if (!call || member !== 'read' || call.parent?.type !== 'expression_statement' || call.parent.parent?.id !== root.id ||
          argumentsOf(call).length !== 1 && !keyword(call, 'encoding')) return null;
      const arg = positional(call), value = arg && this.prim(ref(resolved.scope, arg)), list = arg && ['list', 'tuple'].includes(arg.type) ? children(arg).map(entry => this.prim(ref(resolved.scope, entry))) : undefined;
      const paths = typeof value === 'string' ? [value] : list?.every(entry => typeof entry === 'string') ? list as string[] : undefined;
      if (!paths) return null;
      reads.push({ at: call.parent, paths });
    }
    let seen = reads;
    if (enclosingFunction(reader) || reader.tree !== module.tree) {
      let called = false;
      for (const statement of statements(root)) {
        if (called && reads.some(entry => entry.at.id === statement.id)) return null;
        called ||= this.mayCallProject(resolved.scope, statement, binding);
      }
    } else seen = reads.filter(entry => entry.at.startIndex < reader.startIndex);
    // Another module that uses the parser (imported under any alias, or reached as `pkg.module.config`) other than
    // to read it.
    const use = new RegExp(String.raw`^\s*\.\s*(?:get|getboolean|getint|getfloat|has_section|has_option|sections|options|items|defaults)\s*\(`);
    for (const other of this.modules.modules.values()) {
      if (other.module === module) continue;
      const text = this.text(other);
      if (!text.includes(binding)) continue;
      const aliases = [...new Set(this.importsOf(other).filter(entry => entry.import.member === binding || entry.name === '*').map(entry => entry.name === '*' ? binding : entry.name))];
      for (const alias of aliases) {
        for (const match of text.matchAll(new RegExp(String.raw`(?<![\w.])${alias}\b`, 'g'))) {
          const line = text.slice(text.lastIndexOf('\n', match.index) + 1, text.indexOf('\n', match.index) >>> 0);
          if (/^\s*(?:from|import)\b/.test(line) || /^\s*\w+\s*,?$/.test(line)) continue;
          if (!use.test(text.slice(match.index + alias.length))) return null;
        }
      }
      for (const match of text.matchAll(new RegExp(String.raw`\.\s*${binding}\b`, 'g'))) {
        if (!use.test(text.slice(match.index + match[0].length))) return null;
      }
    }
    const files: { file: string; sections: Map<string, Map<string, string>> }[] = [];
    for (const path of seen.flatMap(entry => entry.paths)) {
      const candidates = [...new Set([join(this.root, path), join(this.root, posix.dirname(module.file), path)])].filter(file => statSync(file, { throwIfNoEntry: false })?.isFile());
      if (candidates.length > 1) return null;
      if (candidates.length === 1) files.push({ file: relative(this.root, candidates[0]).split(sep).join('/'), sections: parseIni(readFileSync(candidates[0], 'utf8')) });
    }
    return {
      files: files.map(entry => entry.file),
      // configparser merges every file first: a section option is the last one any file set; only when no file sets it
      // in the section does [DEFAULT] (again the last one set) apply, and only to a section some file has (a missing
      // section takes the fallback).
      lookup: (section, option) => {
        const key = option.toLowerCase();
        const last = (name: string) => files.reduce<{ value: string; file: string } | undefined>((found, { file, sections }) => {
          const value = sections.get(name)?.get(key);
          return value !== undefined ? { value, file } : found;
        }, undefined);
        return last(section) ?? (files.some(entry => entry.sections.has(section)) ? last('DEFAULT') : undefined) ?? 'absent';
      }
    };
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
    const node = depth <= 16 && this.fuel.spend(value) ? unwrap(value.node) : undefined;
    if (!node) return;
    const { scope } = value, sub = (n?: PyNode, o = out) => n ? this.eval(ref(scope, n), env, o, seen, depth + 1) : undefined;
    switch (node.type) {
      case 'true': case 'false': return node.type === 'true';
      case 'none': return null;
      case 'integer': return /^\d[\d_]*$/.test(node.text) ? Number(node.text.replace(/_/g, '')) : undefined;
      case 'float': return /^(?:\d[\d_]*\.[\d_]*|\.\d[\d_]*)$/.test(node.text) ? Number(node.text.replace(/_/g, '')) : undefined;
      case 'string': { const s = stringLiteral(node); return s !== undefined ? (!s.includes('\\') ? s : undefined) : this.formatted(node, sub); }
      case 'concatenated_string': { let text = ''; for (const part of children(node)) { const v = sub(part); if (typeof v !== 'string') return; text += v; } return text; }
      case 'list': case 'tuple': case 'set': {
        const items: EvalVal[] = [];
        for (const c of children(node)) {
          if (c.type === 'list_splat') { const v = sequence(sub(children(c)[0])); if (!v) return; items.push(...v); continue; }
          const v = !c.type.endsWith('_splat') ? sub(c) : undefined; if (v === undefined) return; items.push(v);
        }
        // A set is read for equality, membership and size only: duplicates collapse, order is not kept.
        return node.type === 'set' ? { set: items.filter((v, i) => items.findIndex(x => pyEq(x, v)) === i) } : node.type === 'tuple' ? { tuple: items } : items;
      }
      case 'dictionary': {
        const dict = new Map<string, EvalVal>();
        for (const entry of children(node)) {
          if (entry.type === 'dictionary_splat') { const v = sub(children(entry)[0]); if (!isDict(v)) return; for (const [k, x] of v.dict) dict.set(k, x); continue; }
          if (entry.type !== 'pair') return;
          const k = sub(field(entry, 'key')), v = sub(field(entry, 'value'));
          if (typeof k !== 'string' || v === undefined) return; dict.set(k, v);
        }
        return { dict };
      }
      case 'unary_operator': {
        const op = field(node, 'operator')?.type, v = sub(field(node, 'argument'));
        return typeof v === 'number' && (op === '-' || op === '+') ? (op === '-' ? -v : v) : undefined;
      }
      case 'binary_operator': {
        const op = field(node, 'operator')?.type, l = sub(field(node, 'left')), r = l === undefined ? undefined : sub(field(node, 'right'));
        if (l === undefined || r === undefined) return;
        if (op === '+' && typeof l === 'string' && typeof r === 'string') return l + r;
        if (op === '+' && Array.isArray(l) && Array.isArray(r)) return [...l, ...r];
        if (op === '+' && isTuple(l) && isTuple(r)) return { tuple: [...l.tuple, ...r.tuple] };
        if (typeof l !== 'number' || typeof r !== 'number' || !Number.isInteger(l) || !Number.isInteger(r)) return;
        return op === '+' ? l + r : op === '-' ? l - r : op === '*' ? l * r : op === '//' && r ? Math.floor(l / r) : op === '%' && r ? ((l % r) + r) % r : undefined;
      }
      case 'subscript': {
        const container = sub(field(node, 'value')), indices = node.childrenForFieldName('subscript').filter(Boolean);
        const index = indices.length === 1 && container !== undefined ? sub(indices[0]!) : undefined;
        if (isDict(container)) return typeof index === 'string' ? container.dict.get(index) : undefined;
        const indexed = typeof container === 'string' ? container : sequence(container);
        if (indexed !== undefined && typeof index === 'number' && Number.isInteger(index)) {
          const at = index < 0 ? indexed.length + index : index;
          return at >= 0 && at < indexed.length ? indexed[at] : undefined;
        }
        return;
      }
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

  // The value a name's binding holds. A module-level name is read only when nothing else rebinds it: not as an
  // attribute from another module (`config.FLAG = x`). A container value (whatever expression built it) is read only
  // when no use of the name may change it in place.
  private evalBinding(target: Ref, name: string, reader: PyNode, out: GuardAssumption[], seen: Set<string>, depth: number): EvalVal | undefined {
    const module = !target.scope.parent;
    name = bindingName(target, name);
    if (module && (this.unsafeGlobal(target.scope.module, name) || this.elsewhere(target.scope, name).stored)) return;
    let found: { value: EvalVal; assumptions: GuardAssumption[] } | undefined;
    if (!module) {
      const own: GuardAssumption[] = [], value = this.eval(target, new Map(), own, seen, depth);
      found = value === undefined ? undefined : { value, assumptions: own };
    } else {
      const key = identity(target);
      found = this.constants.get(key);
      if (!found) {
        const own: GuardAssumption[] = [], value = this.eval(target, new Map(), own, seen, depth);
        if (value === undefined) return;
        this.constants.set(key, found = { value, assumptions: own });
      }
    }
    if (!found || isMutable(found.value) && this.changedConstant(target, name, reader, nested(found.value))) return;
    out.push(...found.assumptions); return found.value;
  }

  // Whether a name bound to a container may be changed in place before `reader` reads it: a use that is not safeUse
  // in the function that binds it (a local), else in its module or another one, and that may run before the read.
  private changedConstant(target: Ref, name: string, reader: PyNode, deep: boolean): boolean {
    const key = `${identity(target)}:${deep}`;
    if (!this.containerUses.has(key)) {
      const left = target.node.parent?.type === 'assignment' ? field(target.node.parent, 'left') : undefined;
      const allowed = new Set(left ? [left.id] : []), fn = target.scope.parent ? enclosingFunction(target.node) : undefined;
      this.containerUses.set(key, target.scope.parent && !fn ? undefined :
        mutatingUses(fn ? field(fn, 'body')! : target.scope.module.tree.rootNode, isName(name), deep, allowed));
    }
    const uses = this.containerUses.get(key);
    return !uses || uses.some(use => use.id !== reader.id && runsBefore(use, reader)) ||
      !target.scope.parent && this.changedElsewhere(target.scope, name, reader, deep);
  }

  private evalName(value: Ref, env: Env, out: GuardAssumption[], seen: Set<string>, depth: number): EvalVal | undefined {
    const { scope, node } = value, key = identity(value);
    if (env.has(node.text)) return env.get(node.text);
    if (seen.has(key)) return;
    if (scope.args?.has(node.text)) {
      const b = scope.args.get(node.text), start = (o = out) => b ? this.eval(b, new Map(), o, new Set(seen).add(key), depth + 1) : undefined;
      const fn = scope.parent ? this.owner(node, node.text) : undefined, rebinds = fn && this.rebinds(fn.fn, node.text);
      // A container argument the body may change in place (passed on, aliased, a method called) is not what it was.
      if (fn) {
        const own: GuardAssumption[] = [], v = start(own);
        if (v !== undefined && isMutable(v) &&
            mutatingUses(field(fn.fn, 'body')!, isName(node.text), nested(v), new Set()).some(use => use.id !== node.id && runsBefore(use, node))) return;
      }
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
      return this.evalBinding(resolved, local ? node.text : scope.imports.get(node.text)!.member ?? node.text, node, out, new Set(seen).add(key), depth + 1);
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

  private evalAttr(value: Ref, out: GuardAssumption[], seen: Set<string>, depth: number, issues: BackendIssue[] = []): EvalVal | undefined {
    const resolved = this.modules.resolve(value);
    if (resolved && 'node' in resolved && resolved.node.id !== value.node.id) {
      return this.evalBinding(resolved, field(value.node, 'attribute')?.text ?? '', value.node, out, new Set(seen).add(identity(value)), depth + 1);
    }
    const target = resolved && 'node' in resolved && resolved.node.type === 'attribute' ? resolved : value, attr = field(target.node, 'attribute')?.text ?? '';
    const member = this.settingsProperty(target, attr, issues);
    if (!member) return;
    // A variable the run environment sets (a Dockerfile ENV, a start script, or an env file the settings class reads)
    // decides the field, not the class default; so does one set differently in places. An env file the class does not
    // read leaves the default, with the env-file partial settingsMember added.
    const exact = this.exactMembers.has(member.node), configured = this.envFiles.get(member.node) ?? [];
    if (!exact) for (const k of new Set([attr, attr.toUpperCase(), attr.toLowerCase()])) {
      for (const hit of [this.runEnv.get(k, target.scope.module.file), this.runEnv.get(k, member.scope.module.file)]) {
        if (hit === null || hit && (!/(?:^|\/)\.env[^/]*$/.test(hit.source) || configured.includes(posix.basename(hit.source)) || configured.includes("*"))) return;
      }
    }
    const fallback = this.settingsDefault(member), before = out.length, val = fallback && this.eval(fallback, new Map(), out, new Set(seen).add(identity(value)), depth + 1);
    if (val === undefined) return;
    if (out.length === before && !exact) {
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
      return fnNode.text === 'len' ? (typeof v === 'string' ? v.length : sequence(v)?.length ?? (isDict(v) ? v.dict.size : isSet(v) ? v.set.length : undefined))
        : fnNode.text === 'str' ? (v === undefined ? '' : pyStr(v))
        : fnNode.text === 'int' ? (typeof v === 'string' && /^\s*[-+]?\d+\s*$/.test(v) ? Number(v) : typeof v === 'boolean' ? Number(v) : typeof v === 'number' && Number.isInteger(v) ? v : undefined)
        : fnNode.text === 'bool' ? (v !== undefined ? truthy(v) : false)
        : fnNode.text === 'list' ? (!args.length ? [] : typeof v === 'string' ? [...v] : sequence(v) ? [...sequence(v)!] : undefined) : undefined;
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
          if ((method === 'startswith' || method === 'endswith') && pos.length === 1 && typeof pos[0] === 'string') return method === 'startswith' ? recv.startsWith(pos[0]) : recv.endsWith(pos[0]);
          return;
        }
        if (isDict(recv) && method === 'get' && !args.some(a => a.type === 'keyword_argument') && args.length >= 1 && args.length <= 2) {
          const k = sub(args[0]), d = args[1] ? sub(args[1]) : null;
          return typeof k !== 'string' || d === undefined ? undefined : recv.dict.has(k) ? recv.dict.get(k) : d;
        }
      }
    }
    if (fnNode.type === 'identifier' && env.has(fnNode.text)) return;
    const config = this.configRead(call, fnNode, out, sub);
    if (config !== NEXT) return config;
    const target = this.modules.local(ref(call.scope, fnNode)), fnKey = target && identity(target), body = target?.node.type === 'function_definition' ? field(target.node, 'body') : undefined;
    if (!target || !body || target.node.children[0]?.type === 'async' || seen.has(fnKey!) || depth > 8 || !this.plainDecorators(target.node) ||
      [...descendants(body)].some(n => n.type === 'yield')) return;
    const fnEnv = this.bindParams(target, call, env, out, seen, depth), res = fnEnv && this.execBlock(body, target.scope, fnEnv, out, new Set(seen).add(fnKey!), depth + 1);
    return res === NEXT ? null : res;
  }

  private comp(clauses: PyNode[], body: PyNode, scope: Scope, env: Env, out: GuardAssumption[], seen: Set<string>, depth: number): EvalVal[] | undefined {
    if (!clauses.length) { const v = this.eval(ref(scope, body), env, out, seen, depth + 1); return v === undefined ? undefined : [v]; }
    const [head, ...tail] = clauses;
    if (head.type === 'if_clause') { const c = this.eval(ref(scope, children(head)[0]), env, out, seen, depth + 1); return c === undefined ? undefined : truthy(c) ? this.comp(tail, body, scope, env, out, seen, depth) : []; }
    if (head.type !== 'for_in_clause' || head.text.startsWith('async')) return;
    const left = field(head, 'left'), iter = field(head, 'right') && this.eval(ref(scope, field(head, 'right')!), env, out, seen, depth + 1), items = typeof iter === 'string' ? [...iter] : sequence(iter) ?? (isDict(iter) ? [...iter.dict.keys()] : undefined);
    if (!items || left?.type !== 'identifier') return;
    const acc: EvalVal[] = [];
    for (const item of items) { const got = this.comp(tail, body, scope, new Map(env).set(left.text, item), out, seen, depth); if (!got) return; acc.push(...got); }
    return acc;
  }

  // Binds a call of a local function to evaluated values, with match()'s rules (a call Python rejects binds nothing).
  // Arguments are read in the caller's env, defaults in the function's module; `*args`/`**kwargs` hold unknown values.
  private bindParams(fn: Ref, call: Ref, callerEnv: Env, out: GuardAssumption[], seen: Set<string>, depth: number): Env | undefined {
    if (argumentsOf(call.node).some(a => a.type.endsWith('_splat'))) return;
    const args: CallArguments = { positional: [], keywords: new Map() };
    for (const a of argumentsOf(call.node)) {
      if (a.type !== 'keyword_argument') args.positional.push(ref(call.scope, a));
      else { const v = field(a, 'value'); if (v) args.keywords.set(nameOf(a), ref(call.scope, v)); }
    }
    const matched = this.match(fn, args, { method: false, strict: true, unknown: false });
    if (!matched) return;
    const fnEnv: Env = new Map();
    for (const [name, actual] of matched.bound) {
      if (!actual) { fnEnv.set(name, undefined); continue; }
      const fromCall = actual.scope === call.scope && actual.node.startIndex >= call.node.startIndex && actual.node.endIndex <= call.node.endIndex;
      const val = this.eval(actual, fromCall ? callerEnv : new Map(), out, seen, depth + 1);
      if (val === undefined) return; fnEnv.set(name, val);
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
