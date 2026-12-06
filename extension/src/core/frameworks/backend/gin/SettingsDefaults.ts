import type { Node } from 'web-tree-sitter';
import { children, field, goString } from '../treesitter/GoSyntax';
import type { Declaration, GoFile, GoPackages } from './GoPackages';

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

function walk(root: Node, visit: (node: Node) => void) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    visit(node);
    for (let index = node.namedChildCount - 1; index >= 0; index--) stack.push(node.namedChild(index)!);
  }
}

// Whether an expression is the target of a write: assigned, incremented, address taken, passed to a call, or declared.
function written(node: Node) {
  let current = node;
  let parent = current.parent;
  while (parent && (parent.type === 'index_expression' || parent.type === 'selector_expression' || parent.type === 'parenthesized_expression') &&
    field(parent, 'index')?.equals(current) !== true && field(parent, 'field')?.equals(current) !== true) {
    current = parent;
    parent = current.parent;
  }
  if (!parent) return false;
  if (parent.type === 'expression_list') {
    const statement = parent.parent;
    return !!statement && ['assignment_statement', 'short_var_declaration'].includes(statement.type) && !!field(statement, 'left')?.equals(parent) ||
      statement?.type === 'argument_list' || statement?.type === 'range_clause';
  }
  return parent.type === 'inc_dec_statement' || parent.type === 'argument_list' || parent.type === 'range_clause' ||
    parent.type === 'unary_expression' && field(parent, 'operator')?.text === '&';
}

type FieldSite = { file: GoFile; lhs: Node[]; rhs: Node[]; target: string };
// Everything the project-wide checks need, gathered in one walk over every file on first use: package-level variables
// written, addressed, passed or shadowed in their own package (`own`) or through an import (`imported`), written
// selectors by field name, and the keys of every keyed element.
type Index = { own: Set<string>; imported: Set<string>; writes: Map<string, { file: GoFile; node: Node }[]>; keys: Set<string> };

// Whether a condition could have a default value at all: it reads a name, field or call somewhere.
function candidate(condition: Node) {
  let found = false;
  walk(condition, node => {
    if (node.type === 'identifier' || node.type === 'selector_expression' || node.type === 'call_expression') found = true;
  });
  return found;
}

const shared = new WeakMap<GoPackages, SettingsDefaults>();

export class SettingsDefaults {
  private index?: Index;
  private readonly fields = new Map<string, FieldSite | undefined>();
  private methods?: Map<string, Declaration[]>;
  private constructor(private readonly packages: GoPackages) {}

  // One per source set, so the anchored and forward searches share the index and caches.
  static of(packages: GoPackages) {
    let defaults = shared.get(packages);
    if (!defaults) shared.set(packages, defaults = new SettingsDefaults(packages));
    return defaults;
  }

  private project(): Index {
    if (this.index) return this.index;
    const index: Index = { own: new Set(), imported: new Set(), writes: new Map(), keys: new Set() };
    const { globals } = this.packages;
    for (const file of this.packages.files) {
      // The first alias each import path has in this file.
      const aliases = new Map<string, string>();
      for (const [alias, path] of file.imports) if (!aliases.has(path)) aliases.set(path, alias);
      walk(file.tree.rootNode, node => {
        if (node.type === 'identifier') {
          const key = `${file.pkg}#${node.text}`;
          if (!globals.has(key) || index.own.has(key)) return;
          const parent = node.parent;
          let declaration = parent?.type === 'var_spec' ? parent.parent : undefined;
          while (declaration && declaration.type !== 'var_declaration') declaration = declaration.parent;
          // A local declaration of the same name shadows it.
          if (parent?.type === 'parameter_declaration' || declaration && declaration.parent?.type !== 'source_file' || written(node)) index.own.add(key);
        } else if (node.type === 'selector_expression') {
          const name = field(node, 'field')?.text;
          if (!name || !written(node)) return;
          const sites = index.writes.get(name) ?? [];
          sites.push({ file, node });
          index.writes.set(name, sites);
          const alias = field(node, 'operand')?.text ?? '';
          const path = file.imports.get(alias);
          if (path !== undefined && path !== file.pkg && aliases.get(path) === alias) index.imported.add(`${path}#${name}`);
        } else if (node.type === 'keyed_element') {
          const key = children(node)[0]?.text;
          if (key !== undefined) index.keys.add(key);
        }
      });
    }
    return this.index = index;
  }

  evaluate(condition: Node, file: GoFile): { value: boolean; notes: string[] } | undefined {
    if (!candidate(condition)) return;
    const notes: string[] = [];
    const value = this.expr(condition, file, notes, new Map(), 0);
    return typeof value === 'boolean' && notes.length ? { value, notes: [...new Set(notes)] } : undefined;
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
    let fn = node.parent;
    while (fn && !functionTypes.has(fn.type)) fn = fn.parent;
    const sites: { lhs: Node[]; rhs: Node[] }[] = [];
    let other = false;
    if (fn) {
      walk(fn, current => {
        if (current.type === 'identifier' && current.text === name && current.parent?.type === 'parameter_declaration') other = true;
        if (current.type === 'var_spec' && children(current).some(child => child.type === 'identifier' && child.text === name)) {
          sites.push({ lhs: children(current).filter(child => child.type === 'identifier'), rhs: children(field(current, 'value')) });
        }
        if (current.type === 'short_var_declaration' || current.type === 'assignment_statement') {
          const lhs = children(field(current, 'left'));
          if (lhs.some(child => child.type === 'identifier' && child.text === name)) sites.push({ lhs, rhs: children(field(current, 'right')) });
        }
        const parent = current.type === 'identifier' && current.text === name ? current.parent : undefined;
        if (parent?.type === 'inc_dec_statement' || parent?.type === 'unary_expression' && field(parent, 'operator')?.text === '&') other = true;
        if (current.type === 'range_clause' && children(field(current, 'left')).some(child => child.text === name)) other = true;
      });
    }
    if (other) return;
    if (!sites.length) return this.global(file.pkg, name, notes, depth);
    if (sites.length !== 1) return;
    return this.assigned(sites[0].lhs, sites[0].rhs, name, file, notes, depth);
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
    const key = `${pkg}#${name}`;
    const index = this.project();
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

  // The one assignment to a field of a struct type declared once without tags (never decoded), if it has no other write.
  private fieldSite(name: string): FieldSite | undefined {
    if (this.fields.has(name)) return this.fields.get(name);
    this.fields.set(name, undefined);
    let declared = 0;
    let tagged = false;
    for (const { node: type } of this.packages.typeNodes.values()) {
      if (type.type !== 'struct_type') continue;
      for (const member of children(children(type)[0])) {
        if (!children(member).some(child => child.type === 'field_identifier' && child.text === name)) continue;
        declared++;
        if (field(member, 'tag')) tagged = true;
      }
    }
    if (declared !== 1 || tagged) return;
    const index = this.project();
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
      if (variable === undefined) return;
      notes.push(`# assumes default ${variable}="" (${at(file, node)}; env may override)`);
      return '';
    }
    if (imported === 'flag' && ['Bool', 'String', 'Int'].includes(name) && args.length === 3) {
      const flag = goString(args[0].text);
      const value = this.expr(args[1], file, [], new Map(), depth + 1);
      if (flag === undefined || value === undefined) return;
      notes.push(`# assumes default -${flag}=${JSON.stringify(String(value))} (${at(file, node)}; flags may override)`);
      return value;
    }
    // The declaration first: a call to anything else (len, a library) has no default, whatever its arguments.
    let declaration;
    if (imported) declaration = this.packages.functions.get(`${imported}#${name}`);
    else if (callee.type === 'identifier') declaration = this.packages.functions.get(`${file.pkg}#${name}`);
    else {
      const methods = this.method(name);
      if (methods.length !== 1) return;
      declaration = methods[0];
    }
    if (!declaration || depth > 8) return;
    const values = args.map(arg => this.expr(arg, file, notes, env, depth + 1));
    if (values.some(value => value === undefined)) return;
    const params = children(field(declaration.node, 'parameters')).flatMap(param => children(param).filter(child => child.type === 'identifier'));
    if (params.length !== values.length) return;
    const inner: Env = new Map(params.map((param, index) => [param.text, values[index] as Scalar]));
    const body = children(field(declaration.node, 'body')).flatMap(node => node.type === 'statement_list' ? children(node) : [node]);
    // A getter: `return <expression>`.
    if (body.length === 1 && body[0].type === 'return_statement') {
      return this.expr(children(children(body[0])[0])[0] ?? children(body[0])[0], declaration.file, notes, inner, depth + 1);
    }
    // A typed wrapper: reads `defaults[key]` from a package-level map literal, or calls another wrapper with its key.
    const result = field(declaration.node, 'result');
    const returns = result?.type === 'parameter_list' ? field(children(result)[0], 'type')?.text : result?.text;
    // A defaults-map read wins over other calls with the key (the store lookup it falls back from); otherwise exactly one
    // call with the key must resolve.
    const reads: (Scalar | undefined)[] = [];
    const calls: { value: Scalar; notes: string[] }[] = [];
    walk(field(declaration.node, 'body')!, current => {
      if (current.type === 'index_expression') {
        const map = unwrap(field(current, 'operand'));
        const index = unwrap(field(current, 'index'));
        if (map?.type !== 'identifier' || index?.type !== 'identifier' || !inner.has(index.text) || written(current)) return;
        reads.push(this.entry(declaration.file, map.text, inner.get(index.text)!, notes));
      } else if (current.type === 'call_expression' && children(field(current, 'arguments')).some(arg => arg.type === 'identifier' && inner.has(arg.text))) {
        const nested = unwrap(field(current, 'function'));
        if (nested?.type === 'selector_expression' && unwrap(field(nested, 'operand'))?.text === 'strconv') return;
        const callNotes: string[] = [];
        const found = this.call(current, declaration.file, callNotes, inner, depth + 4);
        if (found !== undefined) calls.push({ value: found, notes: callNotes });
      }
    });
    let value: Scalar | undefined;
    if (reads.length) value = reads.length === 1 ? reads[0] : undefined;
    else if (calls.length === 1) {
      value = calls[0].value;
      notes.push(...calls[0].notes);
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

  // Methods (`pkg#Type.name`) by name.
  private method(name: string) {
    if (!this.methods) {
      this.methods = new Map();
      for (const [key, declaration] of this.packages.functions) {
        if (!key.split('#').at(-1)!.includes('.')) continue;
        const method = key.slice(key.lastIndexOf('.') + 1);
        this.methods.set(method, [...this.methods.get(method) ?? [], declaration]);
      }
    }
    return this.methods.get(name) ?? [];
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
    notes.push(`# assumes default ${key}=${JSON.stringify(String(value))} (${at(binding.file, entries[0])}; config may override)`);
    return value;
  }
}
