import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { BackendIssue, Site } from '../BackendTypes';
import { RunEnv } from '../RunEnv';
import {
  argumentsOf, callee, children, descendants, field, keyword, nameOf, positional, statements, stringLiteral, unwrap,
  type PyModule, type PyNode
} from '../treesitter/PySyntax';
import { identity, ref, site, type PyModules, type Ref, type Scope } from './PyModules';

export type GuardAssumption = {
  note: string; at: Site; kind: 'settings' | 'env'; summary: string; envFile?: boolean;
  // A configuration option read at its template default or in-code fallback, shown as `value`; `examples` are
  // deployment, CI, test or documentation files that override it (file:line), which the default run does not read.
  option?: { section: string; key: string; value: string; examples: string[] };
};
export type GuardResult = { value: boolean; text: string; negatedText: string; at: Site; assumptions: GuardAssumption[]; env: boolean; detail: string };
export interface SettingsLookup { property(value: Ref, name: string, issues: BackendIssue[]): Ref | undefined; fallback(member: Ref): Ref | undefined; }

type EvalVal = boolean | number | string | null | EvalVal[];
type Env = Map<string, EvalVal | undefined>;
const NEXT = Symbol('next');
const truthy = (v: EvalVal): boolean => Array.isArray(v) || typeof v === 'string' ? v.length > 0 : typeof v === 'number' ? v !== 0 : !!v;
const pyRepr = (v: EvalVal): string => v === null ? 'None' : typeof v === 'boolean' ? (v ? 'True' : 'False') : typeof v === 'string' ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(pyRepr).join(', ')}]` : String(v);
// Run files that illustrate, test or deploy the app rather than run it by default: Dockerfiles, compose files, example
// env files, and anything under CI, test, example or documentation directories.
const exampleRun = /(?:^|\/)(?:\.github|\.circleci|\.?ci|e2e|tests?|testing|docs?|examples?|demos?|samples?|templates?)\/|(?:^|\/)(?:Dockerfile(?:[.-][\w.-]+)?|[\w.-]+\.dockerfile|(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml|\.env\.(?:example|sample|template|dist|tests?|ci)|README[\w.-]*)$|(?:^|\/)package\.json (?:test|ci|e2e)\b[\w:-]* script$/i;
/** Shown value of an option default: `empty` for "", [] and an empty list, `None` for null. */
const optionValue = (v: EvalVal): string => v === '' || Array.isArray(v) && !v.length ? 'empty' : v === null ? 'None' : typeof v === 'boolean' ? (v ? 'True' : 'False') : Array.isArray(v) ? v.join(',') : String(v);
/** `; overridden in a, b examples` for an option the default run does not override, '' without examples. */
export const exampleNote = (option?: GuardAssumption['option']) => option?.examples.length
  ? `; overridden in ${option.examples.slice(0, 4).join(', ')}${option.examples.length > 4 ? ` and ${option.examples.length - 4} more` : ''} examples` : '';
const pyEq = (a: EvalVal, b: EvalVal): boolean => (typeof a === 'boolean' || typeof a === 'number') && (typeof b === 'boolean' || typeof b === 'number')
  ? Number(a) === Number(b) : Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => pyEq(x, b[i])) : a === b;

function pyCmp(op: string, a: EvalVal, b: EvalVal): boolean | undefined {
  if (op === '==' || op === '!=') return (op === '==') === pyEq(a, b);
  if (op === 'is' || op === 'is not') return a === null || typeof a === 'boolean' || b === null || typeof b === 'boolean' ? (op === 'is') === (a === b) : typeof a !== typeof b ? op === 'is not' : undefined;
  if (op === 'in' || op === 'not in') return Array.isArray(b) ? (op === 'in') === b.some(x => pyEq(a, x)) : typeof a === 'string' && typeof b === 'string' ? (op === 'in') === b.includes(a) : undefined;
  const d = (typeof a === 'number' || typeof a === 'boolean') && (typeof b === 'number' || typeof b === 'boolean') ? Number(a) - Number(b) : typeof a === 'string' && typeof b === 'string' ? (a < b ? -1 : a > b ? 1 : 0) : undefined;
  return d === undefined ? undefined : op === '<' ? d < 0 : op === '<=' ? d <= 0 : op === '>' ? d > 0 : op === '>=' ? d >= 0 : undefined;
}

/** Evaluates FastAPI/Starlette configuration guards at declared settings defaults and RunEnv. */
export class ConfigGuards {
  private readonly unsafeGlobals = new WeakMap<PyModule['tree'], Set<string>>();
  private readonly constants = new Map<string, { value: EvalVal; assumptions: GuardAssumption[] }>();
  private readonly rebindCache = new WeakMap<PyModule['tree'], Map<string, { sites: PyNode[]; unsafe: boolean }>>();
  // Option declarations of each configuration template (INI `[section] key = value`, YAML `section: key: value` or
  // `section: ...: key: default: value`), keyed `section\0key`; undefined values are not literal.
  private declared?: Map<string, { value: string | null | undefined; at: Site }[]>;
  // Per option: an override in the app's own runtime source (file:line), and the example files that override it.
  private readonly overrides = new Map<string, { source?: string; examples: string[] }>();
  // Why the last configuration read was undetermined.
  private miss?: string;
  constructor(private readonly modules: PyModules, private readonly runEnv: RunEnv, private readonly settings: SettingsLookup,
    private readonly root = '', private readonly configFiles: string[] = [], private readonly exampleFiles: string[] = [],
    private readonly runtime: (file: string) => boolean = () => true) {}

  /** The string value of `node` at declared defaults and RunEnv, with the assumptions it took. */
  text(scope: Scope, node: PyNode): { value: string; assumptions: GuardAssumption[] } | undefined {
    const assumptions: GuardAssumption[] = [], value = this.eval(ref(scope, node), new Map(), assumptions, new Set(), 0);
    return typeof value === 'string' ? { value, assumptions } : undefined;
  }

  /** The dotted path a configuration import helper (`conf.getimport(section, key)`) reads at declared defaults; why it
   * is undetermined, or undefined when `node` is not such a call. */
  importPath(scope: Scope, node: PyNode): { value: string; assumptions: GuardAssumption[] } | string | undefined {
    const fn = node.type === 'call' ? callee(node) : undefined, recv = field(fn, 'object');
    if (fn?.type !== 'attribute' || !/^get_?import$/.test(field(fn, 'attribute')?.text ?? '') || !recv || !this.configParser(ref(scope, recv))) return;
    if (argumentsOf(node).some(a => a.type === 'keyword_argument' && !/^(?:section|key|option|fallback)$/.test(nameOf(a)) || a.type.endsWith('splat'))) return;
    const assumptions: GuardAssumption[] = [], sub = (n?: PyNode) => n ? this.eval(ref(scope, n), new Map(), assumptions, new Set(), 1) : undefined;
    this.miss = undefined;
    const value = this.configRead(ref(scope, node), 'get', sub(positional(node) ?? keyword(node, 'section')),
      sub(positional(node, 1) ?? keyword(node, 'key') ?? keyword(node, 'option')), keyword(node, 'fallback'), assumptions, sub);
    return typeof value === 'string' ? { value, assumptions } : value === undefined ? this.miss ?? 'option has no literal default' : 'option is not a string';
  }

  /** Evaluates `condition` under defaults/RunEnv, returning undefined when runtime or conflicting. */
  evaluate(scope: Scope, condition: PyNode | undefined): GuardResult | undefined {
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
      case 'subscript': {
        // `config["section"]["key"]` on a ConfigParser: the declared option, without a fallback.
        const inner = unwrap(field(node, 'value')), recv = inner?.type === 'subscript' ? field(inner, 'value') : undefined;
        if (!recv || !this.configParser(ref(scope, recv))) return;
        return this.configRead(value, 'get', sub(field(inner!, 'subscript')), sub(field(node, 'subscript')), undefined, out, sub);
      }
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

  /** Whether the name `node` reads is a parameter of an enclosing function that the body rebinds. */
  rebound(scope: Scope, node: PyNode): boolean {
    for (let s: Scope | undefined = scope; s?.parent; s = s.parent) {
      if (s.locals.has(node.text) && !s.args?.has(node.text)) return false;
      if (!s.args?.has(node.text)) continue;
      const fn = this.owner(node, node.text), r = fn && this.rebinds(fn.fn, node.text);
      return !!r && (r.unsafe || r.sites.length > 0);
    }
    return false;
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
    const member = this.settings.property(target, attr, issues);
    if (!member) return;
    let configured = false;
    for (const k of new Set([attr, attr.toUpperCase(), attr.toLowerCase()])) for (const file of [target.scope.module.file, member.scope.module.file]) {
      const hit = this.runEnv.get(k, file); if (hit === null) return; configured ||= !!hit;
    }
    const fallback = this.settings.fallback(member), before = out.length, val = fallback && this.eval(fallback, new Map(), out, new Set(seen).add(identity(value)), depth + 1);
    if (val === undefined) return;
    if (out.length === before) {
      const at = site(member), lhs = value.node.text.replace(/\s*\r?\n\s*/g, ' ');
      out.push({ note: `# assumes default ${lhs}=${pyRepr(val)} (${at.file}:${at.line}; env may override)`, at, kind: 'settings', summary: `${lhs}=${pyRepr(val)}`, envFile: configured || issues.length > 0 });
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
        if (/^get(?:boolean|int|float|list)?$/.test(method) && this.configParser(ref(call.scope, recvNode))) {
          // ConfigParser.get(section, option, *, raw, vars, fallback), `key=` in subclasses: raw/vars change the lookup.
          if (args.some(a => a.type === 'keyword_argument' && !/^(?:section|key|option|fallback)$/.test(nameOf(a)))) return;
          return this.configRead(call, method, sub(positional(call.node) ?? keyword(call.node, 'section')),
            sub(positional(call.node, 1) ?? keyword(call.node, 'key') ?? keyword(call.node, 'option')), keyword(call.node, 'fallback'), out, sub);
        }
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

  // A module-level ConfigParser (or subclass) instance.
  private configParser(recv: Ref): boolean {
    const bound = this.modules.local(recv), fn = bound?.node.type === 'call' ? callee(bound.node) : undefined;
    const parser = (cls: Ref, depth: number): boolean => {
      const v = depth < 8 ? this.modules.resolve(cls) : undefined;
      return !!v && ('external' in v ? /^configparser\.(?:Raw|Safe)?ConfigParser$/.test(v.external)
        : 'node' in v && v.node.type === 'class_definition' && children(field(v.node, 'superclasses')).some(b => parser(ref(v.scope, b), depth + 1)));
    };
    return !!fn && parser(ref(bound!.scope, fn), 0);
  }

  // An option read at its configuration template default (a declared `~`/null is None), else the call's fallback. An
  // override in the app's runtime source or its run configuration (`..._SECTION__KEY` in a `.env` or the start script),
  // conflicting templates or a non-literal value leave it undetermined; overrides only in Dockerfiles, compose files, CI,
  // tests, examples or docs are listed on the assumption instead.
  private configRead(at: Ref, method: string, section: EvalVal | undefined, key: EvalVal | undefined, fallback: PyNode | undefined,
    out: GuardAssumption[], sub: (n?: PyNode) => EvalVal | undefined): EvalVal | undefined {
    if (typeof section !== 'string' || typeof key !== 'string' || !/^[\w.-]+$/.test(section + key)) return;
    const option = `${section}.${key}`, file = at.scope.module.file;
    const envName = new RegExp(`(?:^|_)${section.replace(/[.-]/g, '_')}__${key.replace(/[.-]/g, '_')}$`, 'i');
    const sources = [...new Set(this.runEnv.names(file).filter(n => envName.test(n)).flatMap(n => this.runEnv.sources(n, file)))];
    const run = sources.filter(source => !exampleRun.test(source));
    if (run.length) { this.miss = `${option} set by the run configuration (${run.join(', ')})`; return; }
    const overrides = this.overridden(section, key, sources);
    if (overrides.source) { this.miss = `${option} overridden in app source ${overrides.source}`; return; }
    const declared = this.templates().get(`${section}\0${key.toLowerCase()}`) ?? [];
    const found = [...new Map(declared.filter(d => d.value !== null).map(d => [d.value, d])).values()];
    if (found.length > 1) { this.miss = `${option} has conflicting template defaults`; return; }
    if (found[0] && found[0].value === undefined) { this.miss = `${option} has no literal default`; return; }
    const none = !found.length && !fallback && declared.length ? declared[0] : undefined;
    let val: EvalVal | undefined = none ? null : found[0]?.value ?? (fallback ? sub(fallback) : undefined);
    if (val === undefined) { this.miss = `${option} has no literal default`; return; }
    if (method === 'getlist') val = val === null ? [] : typeof val === 'string' ? val.split(',').map(v => v.trim()).filter(Boolean) : Array.isArray(val) ? val : undefined;
    else if ((found[0] || none) && method !== 'get' && val !== null) {
      const t = String(val).trim().toLowerCase();
      val = method === 'getboolean' ? (/^(?:1|yes|true|on)$/.test(t) ? true : /^(?:0|no|false|off)$/.test(t) ? false : undefined)
        : /^-?\d+$/.test(t) ? Number(t) : undefined;
    } else if (val === null && method !== 'get') val = undefined;
    if (val === undefined) { this.miss = `${option} default is not a ${method.slice(3) || 'string'}`; return; }
    const where = (none ?? found[0])?.at ?? site(at), shown = `[${section}] ${key}=${pyRepr(val)}`;
    const opt = { section, key, value: optionValue(val), examples: overrides.examples };
    out.push({ note: `# assumes default ${shown} (${where.file}:${where.line}; config/env may override${exampleNote(opt)})`, at: where, kind: 'settings', summary: shown,
      option: opt });
    return val;
  }

  // Where `section.key` is overridden outside the template: the first runtime module that names its env variable
  // (`"PKG__SECTION__KEY"`) or sets it (`conf.set("section", "key", ...)`), and the example run files (`sources` from
  // RunEnv, plus compose files, Dockerfiles and docs collected with the sources) that set the variable, as file:line.
  private overridden(section: string, key: string, sources: string[]) {
    const id = `${section}\0${key}`, cached = this.overrides.get(id);
    if (cached) return cached;
    const esc = (t: string) => t.replace(/[.-]/g, m => m === '.' ? '[._]' : '[-_]');
    const env = new RegExp(`\\b[A-Za-z0-9_]*${esc(section)}__${esc(key)}\\b`, 'i');
    const code = new RegExp(`(['"])[A-Za-z0-9_]*${esc(section)}__${esc(key)}\\1|\\.set\\(\\s*(['"])${section.replace(/\./g, '\\.')}\\2\\s*,\\s*(['"])${key.replace(/\./g, '\\.')}\\3`, 'i');
    const line = (text: string, pattern: RegExp) => { const m = pattern.exec(text); return m ? text.slice(0, m.index).split('\n').length : 0; };
    let source: string | undefined;
    for (const module of this.modules.modules.values()) {
      const { file, tree } = module.module, text = tree.rootNode.text;
      if (this.runtime(file) && code.test(text)) { source = `${file}:${line(text, code)}`; break; }
    }
    const examples: string[] = [];
    for (const file of new Set([...sources.filter(s => !s.endsWith(' script')), ...this.exampleFiles.slice(0, 256)])) {
      let text: string;
      try { if (statSync(join(this.root, file)).size > 1 << 20) continue; text = readFileSync(join(this.root, file), 'utf8'); } catch { continue; }
      const at = line(text, env);
      if (at) examples.push(`${file}:${at}`);
    }
    const res = { source, examples };
    this.overrides.set(id, res);
    return res;
  }

  private templates() {
    if (this.declared) return this.declared;
    const map = this.declared = new Map<string, { value: string | null | undefined; at: Site }[]>();
    const add = (k: string, value: string | null | undefined, at: Site) => map.set(k, [...map.get(k) ?? [], { value, at }]);
    const scalar = (raw: string) => /^(?:~|null)$/i.test(raw) ? null : /^"([^"\\]*)"$|^'([^']*)'$/.exec(raw)?.slice(1).find(v => v !== undefined) ??
      (/^[^"'|>&*!{[%@`]/.test(raw) || raw === '' ? raw : undefined);
    for (const file of this.configFiles.slice(0, 256)) {
      let text: string;
      try { if (statSync(join(this.root, file)).size > 1 << 20) continue; text = readFileSync(join(this.root, file), 'utf8'); } catch { continue; }
      const lines = text.split(/\r?\n/);
      if (/\.(?:cfg|ini)$/.test(file)) {
        let section: string | undefined, last: string | undefined;
        lines.forEach((line, i) => {
          const head = /^\[([^\]]+)\]\s*$/.exec(line), opt = !/^[\s#;[]/.test(line) && /^([^=:]+?)\s*[=:]\s*(.*)$/.exec(line);
          if (head) { section = head[1].trim(); last = undefined; }
          else if (/^\s+\S/.test(line) && last) add(last, undefined, { file, line: i + 1 }); // continuation: multi-line value
          else if (section && opt) add(last = `${section}\0${opt[1].toLowerCase()}`, /%\(|\$|\{/.test(opt[2]) ? undefined : opt[2].trim(), { file, line: i + 1 });
        });
        continue;
      }
      const stack: { indent: number; key: string }[] = [];
      lines.forEach((line, i) => {
        const m = /^(\s*)([A-Za-z_][\w.-]*)\s*:(?:\s+(.*?))?\s*$/.exec(line.replace(/\s+#.*$/, ''));
        if (!m) return;
        while (stack.length && stack[stack.length - 1].indent >= m[1].length) stack.pop();
        stack.push({ indent: m[1].length, key: m[2] });
        const path = stack.map(s => s.key), n = path.length, leaf = path[n - 1] === 'default' ? n - 2 : n - 1;
        if (m[3] && leaf >= 1 && leaf <= 2) add(`${path[0]}\0${path[leaf].toLowerCase()}`, scalar(m[3]), { file, line: i + 1 });
      });
    }
    return map;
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
