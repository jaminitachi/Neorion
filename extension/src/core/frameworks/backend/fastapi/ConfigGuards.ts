import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { BackendIssue, Site } from '../BackendTypes';
import { RunEnv } from '../RunEnv';
import {
  argumentsOf, callee, children, definition, descendants, field, keyword, nameOf, positional, statements, stringLiteral, unwrap,
  type PyModule, type PyNode
} from '../treesitter/PySyntax';
import { identity, ref, site, type PyModules, type Ref, type Scope } from './PyModules';

export type GuardAssumption = { note: string; at: Site; kind: 'settings' | 'env'; summary: string; envFile?: boolean };
export type GuardResult = { value: boolean; text: string; negatedText: string; at: Site; assumptions: GuardAssumption[]; env: boolean; detail: string };
export interface SettingsLookup { property(value: Ref, name: string, issues: BackendIssue[]): Ref | undefined; fallback(member: Ref): Ref | undefined; }

type EvalVal = boolean | number | string | null | EvalVal[];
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

/** Evaluates FastAPI/Starlette configuration guards at declared settings defaults and RunEnv. */
export class ConfigGuards {
  private readonly unsafeGlobals = new WeakMap<PyModule['tree'], Set<string>>();
  private readonly constants = new Map<string, { value: EvalVal; assumptions: GuardAssumption[] }>();
  private readonly rebindCache = new WeakMap<PyModule['tree'], Map<string, { sites: PyNode[]; unsafe: boolean }>>();
  // Option defaults of the configuration templates under each package directory: `section\0key` -> declarations.
  private readonly templates = new Map<string, Map<string, { value: string | null; at: Site }[]>>();
  private readonly overrides = new Map<string, boolean>();
  private readonly readers = new Map<string, boolean>();
  private runtimeTexts?: string[];
  private ini?: Map<string, string[]>;
  // Liveness of runtime .cfg/.ini files (see live), and the ones whose liveness is being decided.
  private readonly liveFiles = new Map<string, boolean>();
  private readonly pending = new Set<string>();
  constructor(private readonly modules: PyModules, private readonly runEnv: RunEnv, private readonly settings: SettingsLookup,
    private readonly root = '', private readonly runtime: (file: string) => boolean = () => true) {}

  /** The dotted path `reader.getimport(section, key)` reads at its template default, with the assumption it took. */
  importPath(scope: Scope, node: PyNode): { value: string; assumptions: GuardAssumption[] } | undefined {
    const fn = node.type === 'call' ? callee(node) : undefined, recv = field(fn, 'object'), assumptions: GuardAssumption[] = [];
    if (fn?.type !== 'attribute' || field(fn, 'attribute')?.text !== 'getimport' || !recv || !this.reader(ref(scope, recv))) return;
    const value = this.read(ref(scope, node), 'get', assumptions, n => this.eval(ref(scope, n), new Map(), assumptions, new Set(), 1));
    return typeof value === 'string' && value ? { value, assumptions } : undefined;
  }

  // A module-level configuration object: the value of a call of a class that is a ConfigParser or defines typed getters,
  // or of a project factory whose return annotation (or returned local) is such a class.
  // A function local bound to such a call counts only for reads before any other use of it (a fresh parser the function
  // has not loaded a file into or changed yet).
  private reader(recv: Ref): boolean {
    const bound = this.modules.local(recv), fn = bound?.node.type === 'call' ? callee(bound.node) : undefined;
    if (!fn) return false;
    if (bound!.scope.parent) {
      let body: PyNode | undefined = bound!.node;
      while (body && body.type !== 'function_definition') body = body.parent ?? undefined;
      const name = recv.node.text, before = (n: PyNode) => n.startIndex > bound!.node.endIndex && n.startIndex < recv.node.startIndex;
      if (recv.node.type !== 'identifier' || !body || [...descendants(body)].some(n => n.type === 'identifier' && n.text === name && before(n) &&
        !(n.parent?.type === 'attribute' && /^get/.test(field(n.parent, 'attribute')?.text ?? '') && n.parent.parent?.type === 'call'))) return false;
      return this.readerCall(bound!, fn);
    }
    const cached = this.readers.get(identity(bound!));
    if (cached !== undefined) return cached;
    const res = this.readerCall(bound!, fn);
    this.readers.set(identity(bound!), res);
    return res;
  }

  private readerCall(bound: Ref, fn: PyNode): boolean {
    const target = this.modules.local(ref(bound.scope, fn));
    if (target?.node.type === 'class_definition') return this.readerClass(target, 0);
    if (target?.node.type !== 'function_definition') return false;
    const annotation = field(target.node, 'return_type'), returned = [...descendants(target.node)].filter(n => n.type === 'return_statement').map(r => children(r)[0]);
    const local = this.modules.scope(target.scope.module, target.node, identity(target) + '#reader', target.scope);
    const made = returned.length === 1 && returned[0]?.type === 'identifier' ? this.modules.local(ref(local, returned[0])) : undefined;
    const named = annotation?.type === 'type' ? children(annotation)[0] : annotation;
    const cls = named ? this.modules.local(ref(target.scope, named))
      : made?.node.type === 'call' ? this.modules.local(ref(made.scope, callee(made.node)!)) : undefined;
    return cls?.node.type === 'class_definition' && this.readerClass(cls, 0);
  }

  private readerClass(cls: Ref, depth: number): boolean {
    const getters = statements(cls.node).map(definition).filter(d => d.type === 'function_definition' && /^get(?:boolean|int|float|list|import)$/.test(nameOf(d)));
    return getters.length >= 2 || depth < 8 && children(field(cls.node, 'superclasses')).some(base => {
      const v = this.modules.resolve(ref(cls.scope, base));
      return !!v && ('external' in v ? /^configparser\.(?:Raw|Safe)?ConfigParser$/.test(v.external) : 'node' in v && v.node.type === 'class_definition' && this.readerClass(v, depth + 1));
    });
  }

  // `reader.get*(section, key, fallback=...)` at the shipped template default (`<section>: options: <key>: default:`),
  // else the fallback. Undetermined when the app's own source or run configuration (.env, start script) overrides the
  // option, a runtime .cfg/.ini sets it, the template declares no value (`~`), or the templates disagree; overrides in
  // docs, examples, tests, CI or files outside the module's directory chain do not count.
  private read(call: Ref, method: string, out: GuardAssumption[], sub: (n: PyNode) => EvalVal | undefined): EvalVal | undefined {
    const node = call.node, arg = (i: number, name: string) => { const n = positional(node, i) ?? keyword(node, name); return n && sub(n); };
    if (argumentsOf(node).some(a => a.type.endsWith('splat') || a.type === 'keyword_argument' && !/^(?:section|key|option|fallback)$/.test(nameOf(a)))) return;
    const section = arg(0, 'section'), key = arg(1, 'key') ?? arg(1, 'option');
    if (typeof section !== 'string' || typeof key !== 'string' || !/^\w+$/.test(section + key) || this.overridden(call, section, key)) return;
    const fbNode = keyword(node, 'fallback'), found = [...new Map((this.template(call.scope.module.file).get(`${section}\0${key.toLowerCase()}`) ?? []).map(d => [d.value, d])).values()];
    if (found.length > 1) return;
    // configparser returns the fallback as given; a declared value goes through the getter's conversion.
    // A declared `default: ~` leaves the value to code outside the template: undetermined.
    if (found.length && found[0].value === null) return;
    const raw = found[0]?.value, t = raw?.trim().toLowerCase() ?? '';
    const val: EvalVal | undefined = !found.length ? (fbNode ? sub(fbNode) : undefined) : method === 'get' ? raw!
      : method === 'getlist' ? (t ? raw!.split(',').map(v => v.trim()).filter(Boolean) : [])
      : method === 'getboolean' ? (/^(?:1|t|y|yes|true|on)$/.test(t) ? true : /^(?:0|f|n|no|false|off|)$/.test(t) ? false : undefined)
      : /^-?\d+$/.test(t) ? Number(t) : undefined;
    if (val === undefined) return;
    const at = found[0]?.at ?? site(call), summary = `${section}.${key}=${pyRepr(val)}`;
    out.push({ note: `# assumes ${section}.${key} unset -> ${found.length ? 'default' : 'fallback'} ${pyRepr(val)} (${at.file}:${at.line}; env may override)`, at, kind: 'settings', summary });
    return val;
  }

  private overridden(call: Ref, section: string, key: string): boolean {
    const id = `${section}\0${key}`.toLowerCase(), cached = this.overrides.get(id);
    if (cached !== undefined) return cached;
    const env = new RegExp(`(?:^|_)${section}__${key}$`, 'i'), sets = new RegExp(`(['"])[\\w]*${section}__${key}\\1|\\.set\\(\\s*(?:section\\s*=\\s*)?(['"])${section}\\2\\s*,\\s*(?:(?:key|option)\\s*=\\s*)?(['"])${key}\\3`, 'i');
    this.runtimeTexts ??= [...this.modules.modules.values()].filter(m => this.runtime(m.module.file)).map(m => m.module.tree.rootNode.text);
    // The run configuration of the reading module (its directory's .env, Dockerfile or start script and their ancestors')
    // and any runtime .cfg/.ini file in the project that sets the option (a parser may read it) override the default.
    const hit = this.runEnv.names(call.scope.module.file).some(([name, source]) => env.test(name) && (!source || this.runtime(source)))
      || this.runtimeTexts.some(text => sets.test(text)) || (this.iniOptions().get(id) ?? []).some(file => this.live(file));
    // Decided while assuming a file unread (see live): valid for that decision only.
    if (!this.pending.size) this.overrides.set(id, hit);
    return hit;
  }

  // Whether the app may read a runtime .cfg/.ini file at the defaults: unless every place that names it (a string
  // containing its file name, in a function) is reached only through calls in the body of an `if` that is false at the
  // defaults, e.g. a test-configuration loader called under `if parser.getboolean("core", "unit_test_mode"):`. A file
  // the source never names may be read through a computed path: it counts. While a file's own liveness is decided it
  // counts as unread: the branch condition is evaluated before the call in it can read the file.
  private live(file: string): boolean {
    if (this.pending.has(file)) return false;
    let res = this.liveFiles.get(file);
    if (res !== undefined) return res;
    this.pending.add(file);
    try {
      const base = file.split('/').pop()!, runtime = [...this.modules.modules.values()].filter(m => this.runtime(m.module.file));
      const enclosing = (n: PyNode | null) => { while (n && n.type !== 'function_definition') n = n.parent; return n ?? undefined; };
      const named = runtime.flatMap(m => m.module.tree.rootNode.text.includes(base)
        ? m.module.tree.rootNode.descendantsOfType('string').filter((n): n is PyNode => !!n && n.text.includes(base)) : []);
      res = !named.length || named.some(string => {
        const fn = enclosing(string), name = fn && nameOf(fn);
        if (!name) return true;
        const calls = runtime.flatMap(m => m.module.tree.rootNode.text.includes(name) ? m.module.tree.rootNode.descendantsOfType('call')
          .filter((c): c is PyNode => !!c && (callee(c)?.type === 'attribute' ? field(callee(c), 'attribute') : callee(c))?.text === name).map(c => ref(m, c)) : []);
        return !calls.length || calls.some(call => !this.skipped(call));
      });
    } finally { this.pending.delete(file); }
    if (!this.pending.size) this.liveFiles.set(file, res);
    return res;
  }

  // A call in the body of its nearest enclosing `if`, whose condition is false at the defaults.
  private skipped({ scope: top, node }: Ref): boolean {
    for (let n = node.parent; n && n.type !== 'function_definition' && n.type !== 'module'; n = n.parent) {
      const stmt = n.parent;
      if (stmt?.type === 'if_statement' && field(stmt, 'consequence')?.id === n.id) {
        let fn: PyNode | null = stmt;
        while (fn && fn.type !== 'function_definition') fn = fn.parent;
        const scope = fn ? this.modules.scope(top.module, fn, `${top.module.file}:${fn.startIndex}#cfg`, top) : top;
        const guard = this.evaluate(scope, field(stmt, 'condition'));
        return guard !== undefined && !guard.value;
      }
      // Any other compound statement (a loop, try, elif/else, the `if` condition itself) decides nothing here.
      if (/^(?:if_statement|elif_clause|else_clause|for_statement|while_statement|try_statement|except_clause|finally_clause|match_statement)$/.test(n.type)) return false;
    }
    return false;
  }

  // `section\0key` (lowercase) of every option set in a runtime .cfg/.ini/.conf file under the project root -> those files.
  private iniOptions() {
    if (this.ini) return this.ini;
    const found = this.ini = new Map<string, string[]>();
    let count = 0;
    const walk = (d: string, depth: number) => {
      let entries; try { entries = readdirSync(join(this.root, d), { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const rel = d ? `${d}/${e.name}` : e.name;
        if (e.name.startsWith('.') || /^(?:node_modules|__pycache__|venv|build|dist)$/.test(e.name) || !this.runtime(rel + (e.isDirectory() ? '/' : ''))) continue;
        if (e.isDirectory() && depth < 8) walk(rel, depth + 1);
        else if (e.isFile() && /\.(?:cfg|ini|conf)$/i.test(e.name) && count++ < 256) {
          let text: string;
          try { if (statSync(join(this.root, rel)).size > 1 << 20) continue; text = readFileSync(join(this.root, rel), 'utf8'); } catch { continue; }
          let section = '';
          for (const line of text.split(/\r?\n/)) {
            const head = /^\s*\[([^\]]+)\]/.exec(line), opt = /^([A-Za-z_][\w.-]*)\s*[=:]/.exec(line);
            if (head) section = head[1].trim();
            else if (opt && section) { const id = `${section}\0${opt[1]}`.toLowerCase(); found.set(id, [...new Set([...found.get(id) ?? [], rel])]); }
          }
        }
      }
    };
    walk('', 0);
    return found;
  }

  // YAML templates in the package that defines the reading module (its top-level package directory), parsed for
  // `<section>: options: <key>: default: <scalar>`; block scalars (`description: |`) are skipped.
  private template(file: string) {
    let dir = file.split('/').slice(0, -1).join('/');
    while (dir.includes('/') && this.modules.modules.has(dir.replace(/\/[^/]+$/, '/__init__.py'))) dir = dir.replace(/\/[^/]+$/, '');
    let map = this.templates.get(dir);
    if (map) return map;
    this.templates.set(dir, map = new Map());
    const files: string[] = [];
    const walk = (d: string, depth: number) => {
      let entries; try { entries = readdirSync(join(this.root, d), { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const rel = d ? `${d}/${e.name}` : e.name;
        if (e.name.startsWith('.') || /^(?:node_modules|__pycache__|venv|build|dist)$/.test(e.name) || !this.runtime(rel + (e.isDirectory() ? '/' : ''))) continue;
        if (e.isDirectory() && depth < 8) walk(rel, depth + 1);
        else if (e.isFile() && /\.ya?ml$/.test(e.name) && files.length < 64) files.push(rel);
      }
    };
    walk(dir, 0);
    for (const f of files) {
      let text: string;
      try { if (statSync(join(this.root, f)).size > 1 << 20) continue; text = readFileSync(join(this.root, f), 'utf8'); } catch { continue; }
      const stack: { indent: number; key: string }[] = []; let block = -1;
      text.split(/\r?\n/).forEach((line, i) => {
        const indent = /^\s*/.exec(line)![0].length;
        if (block >= 0 && (!line.trim() || indent > block)) return;
        block = -1;
        const m = /^(\s*)([A-Za-z_][\w.-]*)\s*:(?:\s+(.*?))?\s*$/.exec(line.replace(/\s+#.*$/, ''));
        if (!m) return;
        while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
        stack.push({ indent, key: m[2] });
        const v = m[3] ?? '';
        if (/^[|>][-+\d]*$/.test(v)) { block = indent; return; }
        if (stack.length !== 4 || stack[1].key !== 'options' || stack[3].key !== 'default') return;
        const value = /^(?:~|null|)$/i.test(v) ? null : /^"([^"\\]*)"$|^'([^']*)'$/.exec(v)?.slice(1).find(x => x !== undefined) ?? (/^[^"'|>&*!{[%@`]/.test(v) ? v : undefined);
        if (value !== undefined) { const k = `${stack[0].key}\0${stack[2].key.toLowerCase()}`; map!.set(k, [...map!.get(k) ?? [], { value, at: { file: f, line: i + 1 } }]); }
      });
    }
    return map;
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
    const member = this.settings.property(target, attr, issues);
    if (!member) return;
    for (const k of new Set([attr, attr.toUpperCase(), attr.toLowerCase()])) if (this.runEnv.get(k, target.scope.module.file) === null || this.runEnv.get(k, member.scope.module.file) === null) return;
    const fallback = this.settings.fallback(member), before = out.length, val = fallback && this.eval(fallback, new Map(), out, new Set(seen).add(identity(value)), depth + 1);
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
        : fnNode.text === 'any' || fnNode.text === 'all' ? (Array.isArray(v) ? (fnNode.text === 'any' ? v.some(truthy) : v.every(truthy)) : undefined)
        : fnNode.text === 'list' ? (!args.length ? [] : typeof v === 'string' ? [...v] : Array.isArray(v) ? [...v] : undefined) : undefined;
    }
    if (fnNode.type === 'attribute') {
      const recvNode = field(fnNode, 'object'), method = field(fnNode, 'attribute')?.text, mod = recvNode?.type === 'identifier' ? this.modules.resolve(ref(call.scope, recvNode)) : undefined;
      if (recvNode && method && !(mod && 'module' in mod)) {
        if (/^get(?:boolean|int|float|list)?$/.test(method) && this.reader(ref(call.scope, recvNode))) return this.read(call, method, out, n => sub(n));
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
