import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Node } from 'web-tree-sitter';
import { children, field, goString } from '../treesitter/GoSyntax';
import type { Binding, Declaration, GoFile, GoPackages } from './GoPackages';

// A condition that is a pure function of configuration defaults: environment variables unset (`os.Getenv` is ""),
// `flag.Bool/String/Int` literal defaults, a package-level struct literal of defaults, and settings getters that look a
// string-literal key up in a package-level map literal of defaults through at most two typed wrappers (getString,
// getBool/getInt parsing it with strconv). Combined with literals, `!`, `&&`, `||` and comparisons. Every default read
// leaves a note: a store, flag or environment variable may override it, so the answer stays partial.
type Scalar = string | boolean | number;
type Env = Map<string, Scalar>;
const functionTypes = new Set(['function_declaration', 'method_declaration', 'func_literal']);
const unwrap = (node: Node | undefined): Node | undefined =>
  node?.type === 'parenthesized_expression' ? unwrap(children(node)[0]) : node;
const at = (file: GoFile, node: Node) => `${file.path}:${node.startPosition.row + 1}`;

// The names a piece of source mentions (string literals and comments dropped), each marked when it follows a `.` or
// precedes a call. Candidacy checks read these names only, so they never touch the syntax tree.
type Name = { name: string; dot: boolean; call: boolean };
const keywords = new Set(['break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for', 'func',
  'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type', 'var',
  'true', 'false', 'nil', 'iota', '_', 'len', 'cap', 'make', 'new', 'append', 'string', 'bool', 'int', 'int64', 'error']);
function names(text: string): Name[] {
  const found: Name[] = [];
  const source = text.replace(/"(?:[^"\\\n]|\\.)*"|`[^`]*`|'(?:[^'\\\n]|\\.)*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '""');
  for (const match of source.matchAll(/(\.\s*)?\b([A-Za-z_]\w*)\b(\s*\()?/g)) {
    if (!keywords.has(match[2])) found.push({ name: match[2], dot: !!match[1], call: !!match[3] });
  }
  return found;
}
const word = (name: string) => new RegExp(`\\b${name}\\b`);
// An environment read or a flag default, the origins that need no package-level declaration.
const origin = /\bGetenv\b|\bflag\s*\.\s*(?:Bool|String|Int)\b/;
// Import paths of libraries that load environment variables from a file (a dotenv file), or a config library that may read one.
const envLoaders = /(?:^|\/)(?:go)?dotenv(?:\/|$)|(?:^|\/)gotenv$|(?:^|\/)cleanenv$|(?:^|\/)envfile$|(?:^|\/)go-envparse$/i;
const viperModule = 'github.com/spf13/viper';

// Visits the descendants of `root` of the given types, found in one tree-sitter query (no other node is materialized).
function each(root: Node, types: string[], visit: (node: Node) => void) {
  for (const node of root.descendantsOfType(types)) if (node) visit(node);
}
const assigning = ['parameter_declaration', 'var_spec', 'short_var_declaration', 'assignment_statement', 'inc_statement',
  'dec_statement', 'unary_expression', 'range_clause'];

// Whether an element read (`m[k]`) is the target of a write: assigned, incremented or addressed.
function written(node: Node) {
  let current = node;
  let parent = current.parent;
  while (parent && (parent.type === 'index_expression' || parent.type === 'selector_expression' || parent.type === 'parenthesized_expression') &&
    field(parent, 'index')?.equals(current) !== true && field(parent, 'field')?.equals(current) !== true) {
    current = parent;
    parent = current.parent;
  }
  if (!parent) return false;
  if (parent.type === 'expression_list') return parent.parent?.type === 'assignment_statement' && !!field(parent.parent, 'left')?.equals(parent);
  return parent.type === 'inc_statement' || parent.type === 'dec_statement' || parent.type === 'unary_expression' && field(parent, 'operator')?.text === '&';
}

type Site = { file: GoFile; node: Node };
// The node types the per-name lookups read: calls, assignments and inc/dec statements, address-of expressions, var specs,
// and short variable declarations, parameters, range clauses and keyed elements.
const siteTypes = new Set(['call_expression', 'assignment_statement', 'inc_statement', 'dec_statement', 'unary_expression', 'var_spec',
  'short_var_declaration', 'parameter_declaration', 'range_clause', 'keyed_element']);
const writeTypes = new Set(['assignment_statement', 'inc_statement', 'dec_statement']);
type FieldSite = { file: GoFile; lhs: Node[]; rhs: Node[]; target: string };
// What the project-wide checks need about one name, built from the sites whose source mentions it: package-level
// variables written, addressed, passed or shadowed in their own package (`own`) or through an import (`imported`), written
// selectors by field name, and the keys of keyed elements. Ranging over a variable or passing one of its elements
// (`f(m[k])`) reads it.
type Index = { own: Set<string>; imported: Set<string>; writes: Map<string, Site[]>; keys: Set<string> };
type Result = { value: boolean; notes: string[] } | undefined;
type Local = { sites: { lhs: Node[]; rhs: Node[] }[]; other: boolean };

const shared = new WeakMap<GoPackages, SettingsDefaults>();

export class SettingsDefaults {
  private readonly indexes = new Map<string, Index>();
  private readonly sitesByName = new Map<string, Site[]>();
  private readonly texts = new Map<GoFile, string>();
  private readonly bodies = new Map<string, { head: string; lines: string[] } | undefined>();
  private readonly fields = new Map<string, FieldSite | undefined>();
  private readonly plain = new Map<string, boolean>();
  private named?: { functions: Map<string, Declaration[]>; methods: Map<string, Declaration[]>; globals: Map<string, Binding[]> };
  private maps?: boolean;
  private readonly fieldWrites = new Map<string, string[]>();
  private readonly results = new Map<string, Result>();
  private readonly locals = new Map<string, Map<string, Local>>();
  private readonly reaching = new Map<string, boolean>();
  private readonly checking = new Set<string>();
  private cutShort = new Map<string, number>();
  private cuts = 0;
  private readonly invoked = new Map<string, { value: Scalar | undefined; notes: string[]; reached: number; assumed: boolean }>();
  // While probing, every package-level variable counts as read-only (`assumed` records that one was read) and `reached`
  // counts the defaults reached.
  private probing = false;
  private assumed = false;
  private reached = 0;
  private envFiles?: { loader: boolean; texts: string[] };
  private constructor(private readonly packages: GoPackages) {}

  // Whether the environment may come from a file in the repository, so an unset variable is no default: the project imports
  // a dotenv loader (or viper and names a `.env` file), or a `.env*` file at the module root sets `variable`.
  private envFromFile(variable: string): boolean {
    if (!this.envFiles) {
      let loader = false;
      for (const file of this.packages.files) {
        for (const path of file.imports.values()) {
          if (envLoaders.test(path) || path === viperModule && /["`][^"`\n]*\.env["`]|SetConfigType\s*\(\s*"(?:dot)?env"/.test(this.text(file))) loader = true;
        }
        if (loader) break;
      }
      const texts: string[] = [];
      if (!loader) {
        let entries: string[] = [];
        try {
          entries = readdirSync(this.packages.root).filter(entry => entry.startsWith('.env'));
        } catch { /* no directory listing: no file */ }
        for (const entry of entries) {
          try {
            texts.push(readFileSync(join(this.packages.root, entry), 'utf8'));
          } catch { /* a directory or unreadable: skipped */ }
        }
      }
      this.envFiles = { loader, texts };
    }
    if (this.envFiles.loader) return true;
    const key = new RegExp(`^\\s*(?:export\\s+)?${variable.replace(/[^\w]/g, '\\$&')}\\s*[=:]`, 'm');
    return this.envFiles.texts.some(text => key.test(text));
  }

  // One per source set, so the anchored and forward searches share the caches.
  static of(packages: GoPackages) {
    let defaults = shared.get(packages);
    if (!defaults) shared.set(packages, defaults = new SettingsDefaults(packages));
    return defaults;
  }

  private text(file: GoFile) {
    let text = this.texts.get(file);
    if (text === undefined) this.texts.set(file, text = file.tree.rootNode.text);
    return text;
  }

  // The site nodes (see siteTypes; `&` only for unary expressions) whose source mentions `name` as a whole word, in walk
  // order: only files whose text contains it are read, and only the ancestors of each occurrence are visited.
  private mentioning(name: string): Site[] {
    const cached = this.sitesByName.get(name);
    if (cached) return cached;
    const found: Site[] = [];
    const pattern = new RegExp(`\\b${name}\\b`, 'g');
    for (const file of this.packages.files) {
      const text = this.text(file);
      if (!text.includes(name)) continue;
      const root = file.tree.rootNode;
      const seen = new Set<number>();
      const sites: Node[] = [];
      for (const match of text.matchAll(pattern)) {
        for (let node: Node | null = root.descendantForIndex(match.index!, match.index! + name.length); node; node = node.parent) {
          if (seen.has(node.id)) break;
          seen.add(node.id);
          if (siteTypes.has(node.type) && (node.type !== 'unary_expression' || field(node, 'operator')?.text === '&')) sites.push(node);
        }
      }
      sites.sort((x, y) => x.startIndex - y.startIndex || y.endIndex - x.endIndex);
      for (const node of sites) found.push({ file, node });
    }
    this.sitesByName.set(name, found);
    return found;
  }

  // The project-wide facts about `name`, from the site nodes whose source mentions it.
  private uses(name: string): Index {
    const cached = this.indexes.get(name);
    if (cached) return cached;
    const index: Index = { own: new Set(), imported: new Set(), writes: new Map(), keys: new Set() };
    const { globals } = this.packages;
    const own = (file: GoFile, name: string) => {
      if (globals.has(`${file.pkg}#${name}`)) index.own.add(`${file.pkg}#${name}`);
    };
    // The first alias each import path has in a file.
    const aliases = new Map<GoFile, Map<string, string>>();
    const alias = (file: GoFile, path: string) => {
      let first = aliases.get(file);
      if (!first) {
        aliases.set(file, first = new Map());
        for (const [name, imported] of file.imports) if (!first.has(imported)) first.set(imported, name);
      }
      return first.get(path);
    };
    // The root variable and the selectors of a write target; an element passed by value is only read.
    const mark = (file: GoFile, target: Node | undefined, passed: boolean) => {
      let node = unwrap(target);
      const selectors: Node[] = [];
      let element = false;
      while (node?.type === 'selector_expression' || node?.type === 'index_expression') {
        if (node.type === 'selector_expression') selectors.push(node);
        else element = true;
        node = unwrap(field(node, 'operand'));
      }
      if (passed && element) return;
      for (const selector of selectors) {
        const name = field(selector, 'field')?.text;
        if (!name) continue;
        const sites = index.writes.get(name) ?? [];
        sites.push({ file, node: selector });
        index.writes.set(name, sites);
        const operand = field(selector, 'operand')?.text ?? '';
        const path = file.imports.get(operand);
        if (path !== undefined && path !== file.pkg && alias(file, path) === operand) index.imported.add(`${path}#${name}`);
      }
      if (node?.type === 'identifier') own(file, node.text);
    };
    const sites = this.mentioning(name);
    const of = (types: Set<string>) => sites.filter(({ node }) => types.has(node.type));
    for (const { file, node } of of(writeTypes)) {
      if (node.type === 'assignment_statement') for (const target of children(field(node, 'left'))) mark(file, target, false);
      else mark(file, children(node)[0], false);
    }
    for (const { file, node } of of(new Set(['unary_expression']))) mark(file, field(node, 'operand'), false);
    for (const { file, node } of of(new Set(['call_expression']))) for (const arg of children(field(node, 'arguments'))) mark(file, arg, true);
    // A local declaration of the same name shadows it.
    for (const { file, node } of of(new Set(['var_spec']))) {
      let declaration = node.parent;
      while (declaration && declaration.type !== 'var_declaration') declaration = declaration.parent;
      if (declaration?.parent?.type === 'source_file') continue;
      for (const name of children(node)) if (name.type === 'identifier') own(file, name.text);
    }
    for (const { file, node } of of(new Set(['short_var_declaration', 'parameter_declaration', 'range_clause', 'keyed_element']))) {
      if (node.type === 'keyed_element') {
        const key = children(node)[0]?.text;
        if (key !== undefined) index.keys.add(key);
      } else if (node.type === 'range_clause') {
        for (const target of children(field(node, 'left'))) mark(file, target, false);
      } else {
        const names = node.type === 'short_var_declaration' ? children(field(node, 'left')) : children(node);
        for (const name of names) if (name.type === 'identifier') own(file, name.text);
      }
    }
    this.indexes.set(name, index);
    return index;
  }

  // Whether the project has a package-level map literal at all: a field default can only come from one.
  private hasMaps() {
    if (this.maps === undefined) {
      this.maps = false;
      for (const binding of this.packages.globals.values()) {
        const literal = unwrap(binding.value);
        if (literal?.type === 'composite_literal' && field(literal, 'type')?.type === 'map_type') this.maps = true;
        if (this.maps) break;
      }
    }
    return this.maps;
  }

  // Declarations by bare name: functions and methods (`pkg#name`, `pkg#Type.name`), and package-level variables.
  private byName() {
    if (!this.named) {
      const named = this.named = { functions: new Map<string, Declaration[]>(), methods: new Map<string, Declaration[]>(), globals: new Map<string, Binding[]>() };
      const add = <T>(map: Map<string, T[]>, name: string, value: T) => map.set(name, [...map.get(name) ?? [], value]);
      for (const [key, declaration] of this.packages.functions) {
        const name = key.slice(key.lastIndexOf('#') + 1);
        add(named.functions, name.slice(name.lastIndexOf('.') + 1), declaration);
        if (name.includes('.')) add(named.methods, name.slice(name.lastIndexOf('.') + 1), declaration);
      }
      for (const [key, binding] of this.packages.globals) add(named.globals, key.slice(key.lastIndexOf('#') + 1), binding);
    }
    return this.named;
  }

  // Whether source text may reach a default, from its names alone: an environment read or flag default, a package-level
  // map literal or a variable whose value reaches one, a function whose body does, a plain field (see plainField) assigned
  // from such text, or (in `fn`) a local on a line that does. A cheap superset of what evaluation reaches, checked before
  // any evaluation.
  private reaches(text: string, depth: number, fn?: Node, file?: GoFile): boolean {
    if (origin.test(text)) return true;
    if (depth > 6) {
      this.cuts++;
      return false;
    }
    for (const { name, dot, call } of names(text)) {
      if (call ? this.reachesBy(`f:${name}`, depth, () => this.byName().functions.get(name)?.some(({ node, file }) =>
        this.reaches(field(node, 'body')?.text ?? '', depth + 1, undefined, file))) :
        this.reachesBy(`g:${name}`, depth, () => this.byName().globals.get(name)?.some(binding => {
          const literal = unwrap(binding.value);
          return literal?.type === 'composite_literal' && field(literal, 'type')?.type === 'map_type' ||
            !!binding.value && this.reaches(binding.value.text, depth + 1, undefined, binding.file);
        })) ||
        // A field's default is read only through fieldSite, which needs a plain field.
        dot && this.hasMaps() && this.plainField(name) && this.reachesBy(`d:${name}`, depth, () => this.writtenFrom(name).some(text => this.reaches(text, depth + 1))) ||
        !dot && !!fn && !file?.imports.has(name) && this.reachesBy(`l:${file?.path}:${fn.startIndex}:${name}`, depth, () => this.local(name, fn, file!, depth))) return true;
    }
    return false;
  }

  // A name met again inside its own check (a cycle) reads as unreached. A miss that a cycle or the depth limit cut short
  // is kept for the current condition only, for checks at the same depth or deeper.
  private reachesBy(key: string, depth: number, check: () => boolean | undefined) {
    const known = this.reaching.get(key);
    if (known !== undefined) return known;
    const cut = this.cutShort.get(key);
    if (cut !== undefined && cut <= depth) return this.cuts++, false;
    if (this.checking.has(key)) return this.cuts++, false;
    const cuts = this.cuts;
    this.checking.add(key);
    const result = !!check();
    this.checking.delete(key);
    if (result || this.cuts === cuts) this.reaching.set(key, result);
    else this.cutShort.set(key, depth);
    return result;
  }

  // The lines of the body of `fn` that mention a local; a parameter or receiver never has a default.
  private local(name: string, fn: Node, file: GoFile, depth: number) {
    // The signature and body lines of each function, read once.
    const key = `${file.path}:${fn.startIndex}`;
    if (!this.bodies.has(key)) {
      const body = field(fn, 'body');
      const text = body ? fn.text : '';
      const offset = body ? body.startIndex - fn.startIndex : 0;
      this.bodies.set(key, body ? { head: text.slice(0, offset), lines: text.slice(offset).split('\n') } : undefined);
    }
    const parts = this.bodies.get(key);
    if (!parts) return false;
    const pattern = word(name);
    if (pattern.test(parts.head)) return false;
    return this.reaches(parts.lines.filter(line => pattern.test(line)).join('\n'), depth + 1, fn, file);
  }

  // The source of each assignment, inc/dec statement or range clause whose targets select the field `name`.
  private writtenFrom(name: string) {
    let texts = this.fieldWrites.get(name);
    if (!texts) {
      this.fieldWrites.set(name, texts = []);
      // Such a target mentions `.name`: only files whose text does are read, and there only the ancestors of each mention.
      const pattern = new RegExp(`\\.\\s*${name}\\b`, 'g');
      const writes: Node[] = [], ranges: Node[] = [];
      for (const file of this.packages.files) {
        const source = this.text(file);
        if (!source.includes(name)) continue;
        const root = file.tree.rootNode;
        const seen = new Set<number>();
        const found: Node[] = [];
        for (const match of source.matchAll(pattern)) {
          for (let node = root.descendantForIndex(match.index!); node; node = node.parent) {
            if (seen.has(node.id)) break;
            seen.add(node.id);
            if (writeTypes.has(node.type) || node.type === 'range_clause') found.push(node);
          }
        }
        const sorted = found.sort((x, y) => x.startIndex - y.startIndex || y.endIndex - x.endIndex);
        for (const node of sorted) (node.type === 'range_clause' ? ranges : writes).push(node);
      }
      for (const node of [...writes, ...ranges]) {
        const text = node.text;
        const assign = /(?<![=!<>])=(?!=)/.exec(text);
        for (const match of text.slice(0, assign ? assign.index : undefined).matchAll(/\.\s*([A-Za-z_]\w*)/g)) if (match[1] === name) texts.push(text);
      }
    }
    return texts;
  }

  evaluate(condition: Node, file: GoFile): Result {
    const key = `${file.path}:${condition.startIndex}:${condition.endIndex}`;
    if (this.results.has(key)) return this.results.get(key);
    let result: Result;
    // Only a condition whose names may reach a default is evaluated.
    let fn = condition.parent;
    while (fn && !functionTypes.has(fn.type)) fn = fn.parent;
    this.cutShort = new Map();
    if (!this.reaches(condition.text, 0, fn ?? undefined, file)) {
      this.results.set(key, result);
      return result;
    }
    // A probe first, with every package-level variable assumed read-only: it reaches every default the real evaluation
    // could, so a condition on locals, literals and plain globals that reaches none bails before any project-wide work.
    // Without a package-level variable read, the probe is the evaluation.
    this.probing = true;
    this.assumed = false;
    this.reached = 0;
    let notes: string[] = [];
    let value: Scalar | undefined;
    try {
      value = this.expr(condition, file, notes, new Map(), 0);
    } finally {
      this.probing = false;
    }
    if (this.reached && this.assumed) value = this.expr(condition, file, notes = [], new Map(), 0);
    if (this.reached && typeof value === 'boolean' && notes.length) result = { value, notes: [...new Set(notes)] };
    this.results.set(key, result);
    return result;
  }

  private expr(input: Node | undefined, file: GoFile, notes: string[], env: Env, depth: number): Scalar | undefined {
    const node = unwrap(input);
    if (!node || depth > 12) return;
    switch (node.type) {
      case 'true': return true;
      case 'false': return false;
      case 'int_literal': return /^\d+$/.test(node.text) ? Number(node.text) : undefined;
      case 'interpreted_string_literal': case 'raw_string_literal': return goString(node.text);
      case 'identifier': return env.has(node.text) ? env.get(node.text) : this.variable(node, file, notes, depth);
      case 'selector_expression': return this.member(node, file, notes, depth);
      case 'call_expression': return this.call(node, file, notes, env, depth);
      case 'unary_expression': {
        const operator = field(node, 'operator')?.text;
        const operand = field(node, 'operand');
        // `*v` of a flag pointer reads its default (see call).
        if (operator === '*' && unwrap(operand)?.type === 'identifier') return this.expr(operand, file, notes, env, depth + 1);
        const value = operator === '!' ? this.expr(operand, file, notes, env, depth + 1) : undefined;
        return typeof value === 'boolean' ? !value : undefined;
      }
      case 'binary_expression': {
        const operator = field(node, 'operator')?.text;
        if (operator === '&&' || operator === '||') {
          // A side that decides the result alone is enough; its notes are the only ones kept.
          const stop = operator === '||';
          const leftNotes: string[] = [], rightNotes: string[] = [];
          const left = this.expr(field(node, 'left'), file, leftNotes, env, depth + 1);
          const right = this.expr(field(node, 'right'), file, rightNotes, env, depth + 1);
          if (left === stop) return notes.push(...leftNotes), stop;
          if (right === stop) return notes.push(...rightNotes), stop;
          if (typeof left !== 'boolean' || typeof right !== 'boolean') return;
          notes.push(...leftNotes, ...rightNotes);
          return !stop;
        }
        // `x != nil` and the like never have a default value.
        if (unwrap(field(node, 'left'))?.type === 'nil' || unwrap(field(node, 'right'))?.type === 'nil') return;
        const left = this.expr(field(node, 'left'), file, notes, env, depth + 1);
        const right = this.expr(field(node, 'right'), file, notes, env, depth + 1);
        if (left === undefined || typeof left !== typeof right) return;
        if (operator === '==') return left === right;
        if (operator === '!=') return left !== right;
        if (typeof left !== 'number') return;
        const r = right as number;
        return operator === '<' ? left < r : operator === '<=' ? left <= r : operator === '>' ? left > r : operator === '>=' ? left >= r : undefined;
      }
    }
  }

  // A local assigned exactly once in its function (not a parameter), or an unwritten package-level variable.
  private variable(node: Node, file: GoFile, notes: string[], depth: number): Scalar | undefined {
    const name = node.text;
    // A name declared in an enclosing if or switch initializer is scoped to that statement; otherwise to the function.
    let scope = node.parent;
    while (scope && !functionTypes.has(scope.type) && !((scope.type === 'if_statement' || scope.type === 'expression_switch_statement') &&
      children(field(field(scope, 'initializer'), 'left')).some(child => child.type === 'identifier' && child.text === name))) scope = scope.parent;
    // Only the initializer of such a statement assigns it before its condition runs.
    const body = scope && !functionTypes.has(scope.type) ? field(scope, 'initializer') : scope;
    const { sites, other } = body ? this.assignments(body, file, name) : { sites: [], other: false };
    if (other) return;
    if (!sites.length) return this.global(file.pkg, name, notes, depth);
    if (sites.length !== 1) return;
    return this.assigned(sites[0].lhs, sites[0].rhs, name, file, notes, depth);
  }

  // The assignments of a name in a function (or statement), and whether it is also a parameter, incremented, addressed or
  // ranged into. One walk per scope records every name.
  private assignments(fn: Node, file: GoFile, name: string): Local {
    const key = `${file.path}:${fn.startIndex}:${fn.type}`;
    let names = this.locals.get(key);
    if (!names) {
      const found = names = new Map<string, Local>();
      const local = (node: Node | undefined) => {
        if (node?.type !== 'identifier') return undefined;
        let entry = found.get(node.text);
        if (!entry) found.set(node.text, entry = { sites: [], other: false });
        return entry;
      };
      const site = (lhs: Node[], rhs: Node[]) => {
        for (const entry of new Set(lhs.map(local))) entry?.sites.push({ lhs, rhs });
      };
      each(fn, assigning, current => {
        switch (current.type) {
          case 'parameter_declaration': for (const child of children(current)) { const entry = local(child); if (entry) entry.other = true; } break;
          case 'var_spec': {
            const lhs = children(current).filter(child => child.type === 'identifier');
            site(lhs, children(field(current, 'value')));
            break;
          }
          case 'short_var_declaration': case 'assignment_statement': site(children(field(current, 'left')), children(field(current, 'right'))); break;
          case 'inc_statement': case 'dec_statement': { const entry = local(children(current)[0]); if (entry) entry.other = true; break; }
          case 'unary_expression': {
            const entry = field(current, 'operator')?.text === '&' ? local(field(current, 'operand')) : undefined;
            if (entry) entry.other = true;
            break;
          }
          case 'range_clause': for (const child of children(field(current, 'left'))) { const entry = local(child); if (entry) entry.other = true; } break;
        }
      });
      this.locals.set(key, names);
    }
    return names.get(name) ?? { sites: [], other: false };
  }

  private assigned(lhs: Node[], rhs: Node[], name: string, file: GoFile, notes: string[], depth: number) {
    const index = lhs.findIndex(child => child.text === name);
    // `v, err := getter()` reads the getter's first result.
    const value = rhs.length === lhs.length ? rhs[index] : rhs.length === 1 && index === 0 && unwrap(rhs[0])?.type === 'call_expression' ? rhs[0] : undefined;
    return value && this.expr(value, file, notes, new Map(), depth + 1);
  }

  private global(pkg: string, name: string, notes: string[], depth: number): Scalar | undefined {
    const key = `${pkg}#${name}`;
    const binding = this.packages.globals.get(key);
    if (!binding?.value || binding.node.type !== 'var_spec' || this.packages.variant.has(key) || !this.readOnly(pkg, name)) return;
    return this.expr(binding.value, binding.file, notes, new Map(), depth + 1);
  }

  // A package-level variable whose every use reads it: never assigned, incremented, addressed, passed or shadowed.
  private readOnly(pkg: string, name: string) {
    if (this.probing) return this.assumed = true;
    const key = `${pkg}#${name}`;
    const index = this.uses(name);
    return !index.own.has(key) && !(/^[A-Z]/.test(name) && index.imported.has(key));
  }

  // `pkg.Var`, `defaults.Field` of a package-level struct literal, or a field written exactly once in the analyzed source
  // from a settings default.
  private member(node: Node, file: GoFile, notes: string[], depth: number): Scalar | undefined {
    const operand = unwrap(field(node, 'operand'));
    const name = field(node, 'field')?.text;
    if (!operand || !name) return;
    if (operand.type === 'identifier' && file.imports.has(operand.text)) return this.global(file.imports.get(operand.text)!, name, notes, depth);
    if (operand.type === 'identifier') {
      const key = `${file.pkg}#${operand.text}`;
      const binding = this.packages.globals.get(key);
      if (binding) {
        const literal = unwrap(binding.value);
        if (literal?.type !== 'composite_literal' || this.packages.variant.has(key) || !this.readOnly(file.pkg, operand.text)) return;
        const entries = children(field(literal, 'body')).filter(entry => entry.type === 'keyed_element' && children(entry)[0]?.text === name);
        return entries.length === 1 ? this.expr(children(children(entries[0])[1])[0] ?? children(entries[0])[1], binding.file, notes, new Map(), depth + 1) : undefined;
      }
    }
    const site = this.fieldSite(name);
    if (!site) return;
    const fieldNotes: string[] = [];
    const value = this.assigned(site.lhs, site.rhs, site.target, site.file, fieldNotes, depth);
    if (!fieldNotes.some(note => note.includes('config may override'))) return;
    notes.push(...fieldNotes);
    return value;
  }

  // Whether exactly one struct type declares a field `name`, without a tag (never decoded).
  private plainField(name: string) {
    let plain = this.plain.get(name);
    if (plain === undefined) {
      let declared = 0;
      let tagged = false;
      for (const { node: type } of this.packages.typeNodes.values()) {
        if (type.type !== 'struct_type' || !type.text.includes(name)) continue;
        for (const member of children(children(type)[0])) {
          if (!children(member).some(child => child.type === 'field_identifier' && child.text === name)) continue;
          declared++;
          if (field(member, 'tag')) tagged = true;
        }
      }
      this.plain.set(name, plain = declared === 1 && !tagged);
    }
    return plain;
  }

  // The one assignment to a field of a struct type declared once without tags (never decoded), if it has no other write.
  private fieldSite(name: string): FieldSite | undefined {
    if (this.fields.has(name)) return this.fields.get(name);
    this.fields.set(name, undefined);
    if (!this.plainField(name) || !this.hasMaps()) return;
    const index = this.uses(name);
    const writes = index.writes.get(name) ?? [];
    if (index.keys.has(name) || writes.length !== 1) return;
    const { file, node } = writes[0];
    const statement = node.parent?.parent;
    if (node.parent?.type !== 'expression_list' || statement?.type !== 'assignment_statement') return;
    const site = { file, lhs: children(field(statement, 'left')), rhs: children(field(statement, 'right')), target: node.text };
    this.fields.set(name, site);
    return site;
  }

  private call(node: Node, file: GoFile, notes: string[], env: Env, depth: number): Scalar | undefined {
    const callee = unwrap(field(node, 'function'));
    const args = children(field(node, 'arguments'));
    const operand = callee?.type === 'selector_expression' ? unwrap(field(callee, 'operand')) : undefined;
    const name = callee?.type === 'selector_expression' ? field(callee, 'field')?.text : callee?.type === 'identifier' ? callee.text : undefined;
    if (!callee || !name) return;
    const imported = operand?.type === 'identifier' && !env.has(operand.text) ? file.imports.get(operand.text) : undefined;
    if (imported === 'os' && name === 'Getenv' && args.length === 1) {
      const variable = goString(args[0].text);
      if (variable === undefined || this.envFromFile(variable)) return;
      this.reached++;
      notes.push(`# assumes default ${variable}="" (${at(file, node)}; env may override)`);
      return '';
    }
    if (imported === 'flag' && ['Bool', 'String', 'Int'].includes(name) && args.length === 3) {
      const flag = goString(args[0].text);
      const value = this.expr(args[1], file, [], new Map(), depth + 1);
      if (flag === undefined || value === undefined) return;
      this.reached++;
      notes.push(`# assumes default -${flag}=${JSON.stringify(String(value))} (${at(file, node)}; flags may override)`);
      return value;
    }
    // The declaration first: a call to anything else (len, a library) has no default, whatever its arguments.
    let declaration;
    if (imported) declaration = this.packages.functions.get(`${imported}#${name}`);
    else if (callee.type === 'identifier') declaration = this.packages.functions.get(`${file.pkg}#${name}`);
    else {
      const methods = this.byName().methods.get(name) ?? [];
      if (methods.length !== 1) return;
      declaration = methods[0];
    }
    if (!declaration || depth > 8) return;
    const values = args.map(arg => this.expr(arg, file, notes, env, depth + 1));
    if (values.some(value => value === undefined)) return;
    // One evaluation per getter and argument values: the defaults it reaches and its notes are replayed.
    const key = `${this.probing}:${declaration.file.path}:${declaration.node.startIndex}:${depth}:${JSON.stringify(values)}`;
    let invoked = this.invoked.get(key);
    if (!invoked) {
      const reached = this.reached, assumed = this.assumed;
      this.reached = 0;
      this.assumed = false;
      const callNotes: string[] = [];
      const value = this.invoke(declaration, values as Scalar[], callNotes, depth);
      this.invoked.set(key, invoked = { value, notes: callNotes, reached: this.reached, assumed: this.assumed });
      this.reached = reached;
      this.assumed = assumed;
    }
    this.reached += invoked.reached;
    if (invoked.assumed) this.assumed = true;
    notes.push(...invoked.notes);
    return invoked.value;
  }

  private invoke(declaration: Declaration, values: Scalar[], notes: string[], depth: number): Scalar | undefined {
    const params = children(field(declaration.node, 'parameters')).flatMap(param => children(param).filter(child => child.type === 'identifier'));
    if (params.length !== values.length) return;
    const inner: Env = new Map(params.map((param, index) => [param.text, values[index]]));
    const body = children(field(declaration.node, 'body')).flatMap(node => node.type === 'statement_list' ? children(node) : [node]);
    // A getter: `return <expression>`.
    if (body.length === 1 && body[0].type === 'return_statement') {
      return this.expr(children(children(body[0])[0])[0] ?? children(body[0])[0], declaration.file, notes, inner, depth + 1);
    }
    // A typed wrapper: reads `defaults[key]` from a package-level map literal, or calls another wrapper with its key.
    const result = field(declaration.node, 'result');
    const returns = result?.type === 'parameter_list' ? field(children(result)[0], 'type')?.text : result?.text;
    // A defaults-map read with the key wins over other calls (the store lookup it falls back from, or a comma-ok check);
    // otherwise every call with the key, or with a local holding a resolved call (`v, err := getString(key)` then
    // `normalize(key, v)`), must resolve to the same value.
    const keys = new Set(inner.keys());
    const reads: (Scalar | undefined)[] = [];
    const calls: { value: Scalar; notes: string[] }[] = [];
    each(field(declaration.node, 'body')!, ['index_expression', 'assignment_statement', 'short_var_declaration', 'call_expression'], current => {
      if (current.type === 'index_expression') {
        const map = unwrap(field(current, 'operand'));
        const index = unwrap(field(current, 'index'));
        // A local or field map indexed with the key is a store lookup, not a default.
        if (map?.type !== 'identifier' || index?.type !== 'identifier' || !keys.has(index.text) || written(current) ||
          !this.packages.globals.has(`${declaration.file.pkg}#${map.text}`)) return;
        reads.push(this.entry(declaration.file, map.text, inner.get(index.text)!, notes));
      } else if (current.type === 'assignment_statement' || current.type === 'short_var_declaration') {
        // A local assigned again no longer holds the resolved value.
        for (const name of children(field(current, 'left'))) if (!keys.has(name.text)) inner.delete(name.text);
      } else if (current.type === 'call_expression' && children(field(current, 'arguments')).some(arg => arg.type === 'identifier' && inner.has(arg.text))) {
        const nested = unwrap(field(current, 'function'));
        if (nested?.type === 'selector_expression' && unwrap(field(nested, 'operand'))?.text === 'strconv') return;
        const callNotes: string[] = [];
        const found = this.call(current, declaration.file, callNotes, inner, depth + 4);
        if (found === undefined) return;
        calls.push({ value: found, notes: callNotes });
        const list = current.parent;
        const statement = list?.parent;
        const local = children(field(statement, 'left'))[0];
        if (list?.type === 'expression_list' && children(list).length === 1 && field(statement!, 'right')?.equals(list) &&
          local?.type === 'identifier' && local.text !== '_' && !keys.has(local.text)) inner.set(local.text, found);
      }
    });
    let value: Scalar | undefined;
    if (reads.length) value = reads.every(read => read === reads[0]) ? reads[0] : undefined;
    else if (calls.length && calls.every(call => call.value === calls[0].value)) {
      value = calls[0].value;
      notes.push(...calls.flatMap(call => call.notes));
    }
    if (value === undefined) return;
    const parses = (fn: string) => new RegExp(`\\bstrconv\\.${fn}\\(`).test(field(declaration.node, 'body')!.text);
    if (returns === 'string') return typeof value === 'string' ? value : undefined;
    if (returns === 'bool') {
      if (typeof value === 'boolean') return value;
      if (!parses('ParseBool')) return;
      return ['1', 't', 'T', 'TRUE', 'true', 'True'].includes(value as string) ? true :
        ['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(value as string) ? false : undefined;
    }
    if (returns === 'int' || returns === 'int64') {
      if (typeof value === 'number') return value;
      return (parses('Atoi') || parses('ParseInt')) && /^[+-]?\d+$/.test(value as string) ? Number(value) : undefined;
    }
  }

  // The literal value of a string key in a package-level map literal that nothing else writes.
  private entry(file: GoFile, map: string, key: Scalar, notes: string[]): Scalar | undefined {
    const binding = this.packages.globals.get(`${file.pkg}#${map}`);
    const literal = unwrap(binding?.value);
    if (!binding || typeof key !== 'string' || literal?.type !== 'composite_literal' || field(literal, 'type')?.type !== 'map_type' ||
      this.packages.variant.has(`${file.pkg}#${map}`) || !this.readOnly(file.pkg, map)) return;
    const entries = children(field(literal, 'body')).filter(entry => entry.type === 'keyed_element' &&
      goString(children(children(entry)[0])[0]?.text ?? children(entry)[0]?.text ?? '') === key);
    if (entries.length !== 1) return;
    const valueNode = children(children(entries[0])[1])[0] ?? children(entries[0])[1];
    const value = this.expr(valueNode, binding.file, [], new Map(), 0);
    if (value === undefined) return;
    this.reached++;
    notes.push(`# assumes default ${key}=${JSON.stringify(String(value))} (${at(binding.file, entries[0])}; config may override)`);
    return value;
  }
}
