import type { Node } from 'web-tree-sitter';
import { children, field, fields, goString } from '../treesitter/GoSyntax';
import type { GoFile, GoPackages } from './GoPackages';

// A router path segment read from a configuration value, such as `e.Group(server.Config.Server.RootPath)`.
// `empty` holds when the value is "" by default: a string field of a package-level variable declared without a value,
// whose every write in the analyzed source is "" by default (a literal "", an environment variable, a command-line
// flag declared with an empty or no default, or a string trimming of one of those), and that nothing else can reach
// (no address taken except by a flag declaration with "" default, no write or escape of an enclosing struct).
// Otherwise the value is unknown.
// `global` holds for a field of a package-level variable; other values (parameters, locals) may come from anywhere.
export type ConfigField = { display: string; empty: boolean; global: boolean };

const functions = new Set(['function_declaration', 'method_declaration', 'func_literal']);
const urfaveModule = /^github\.com\/urfave\/cli(?:\/v[23])?$/;
const trims = new Set(['TrimSuffix', 'TrimPrefix', 'TrimSpace', 'TrimRight', 'TrimLeft', 'Trim', 'ToLower', 'ToUpper']);

const unwrap = (node: Node | undefined | null): Node | undefined =>
  node?.type === 'parenthesized_expression' ? unwrap(children(node)[0]) : node ?? undefined;

function walk(root: Node, visit: (node: Node) => void) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    visit(node);
    stack.push(...children(node));
  }
}

export class ConfigPrefix {
  private flags?: Map<string, (Node | 'absent')[]>;
  private readonly cache = new Map<string, boolean>();

  constructor(private readonly packages: GoPackages) {}

  // A selector chain or identifier used as a path. Undefined when the node is neither.
  resolve(node: Node, file: GoFile): ConfigField | undefined {
    node = unwrap(node)!;
    const segments: string[] = [];
    let root: Node | undefined = node;
    while (root?.type === 'selector_expression') {
      segments.unshift(field(root, 'field')?.text ?? '');
      root = unwrap(field(root, 'operand'));
    }
    if (root?.type !== 'identifier' || segments.some(segment => !segment)) return;
    const display = node.text.replace(/\s+/g, '');
    if (this.local(root)) return { display, empty: false, global: false };
    let key: string;
    let path: string[];
    if (file.imports.has(root.text)) {
      if (!segments.length) return;
      key = `${file.imports.get(root.text)}#${segments[0]}`;
      path = segments.slice(1);
    } else {
      key = `${file.pkg}#${root.text}`;
      path = segments;
    }
    const cacheKey = `${key}.${path.join('.')}`;
    if (!this.cache.has(cacheKey)) {
      let empty = false;
      try {
        empty = this.emptyGlobal(key, path);
      } catch {
        empty = false;
      }
      this.cache.set(cacheKey, empty);
    }
    return { display, empty: this.cache.get(cacheKey)!, global: true };
  }

  // Whether an identifier is declared by the function enclosing it (a parameter, receiver or local).
  private local(identifier: Node) {
    for (let current: Node | null = identifier.parent; current; current = current.parent) {
      if (!functions.has(current.type)) continue;
      let found = false;
      walk(current, node => {
        if (found) return;
        const names = ['short_var_declaration', 'var_spec', 'const_spec', 'parameter_declaration', 'variadic_parameter_declaration',
          'range_clause'].includes(node.type) ? [...fields(node, 'name'), ...children(field(node, 'left'))] : [];
        if (names.some(name => name.text === identifier.text)) found = true;
      });
      if (found) return true;
    }
    return false;
  }

  private emptyGlobal(key: string, path: string[]): boolean {
    const binding = this.packages.globals.get(key);
    if (!binding || binding.node.type !== 'var_spec' || this.packages.variant.has(key) || fields(binding.node, 'name').length !== 1) {
      return false;
    }
    // Declared without a value, as an empty composite literal, or with new(T): every field holds its zero value.
    const value = unwrap(binding.value);
    let type = field(binding.node, 'type') ?? undefined;
    if (value?.type === 'composite_literal') {
      if (children(field(value, 'body')).length) return false;
      type = field(value, 'type') ?? undefined;
    } else if (value?.type === 'call_expression' && field(value, 'function')?.text === 'new') {
      type = children(field(value, 'arguments'))[0];
    } else if (value) return false;
    if (!this.stringField(binding.file, type, path)) return false;
    const [pkg, name] = [key.slice(0, key.indexOf('#')), key.slice(key.indexOf('#') + 1)];
    for (const file of this.packages.files) {
      if (file.pkg !== pkg && [...file.imports].some(([alias, imported]) => alias === '.' && imported === pkg)) return false;
      let safe = true;
      walk(file.tree.rootNode, node => {
        if (!safe) return;
        let start: Node | undefined;
        if (file.pkg === pkg) {
          if (node.type === 'identifier' && node.text === name && !binding.node.equals(node.parent!) &&
            !(node.parent?.type === 'selector_expression' && field(node.parent, 'field')?.equals(node))) start = node;
        } else if (node.type === 'selector_expression' && field(node, 'field')?.text === name) {
          const operand = field(node, 'operand');
          if (operand?.type === 'identifier' && file.imports.get(operand.text) === pkg) start = node;
        }
        if (start && !this.safeMention(start, path, file)) safe = false;
      });
      if (!safe) return false;
    }
    return true;
  }

  // A mention of the variable, extended through the field selections that follow it.
  private safeMention(start: Node, path: string[], file: GoFile) {
    const chain: string[] = [];
    let top = start;
    while (top.parent?.type === 'selector_expression' && field(top.parent, 'operand')?.equals(top)) {
      const call = top.parent.parent;
      // A method called on the variable or one of its enclosing structs may change the field.
      if (call?.type === 'call_expression' && field(call, 'function')?.equals(top.parent)) {
        return chain.length > path.length || chain.some((segment, index) => segment !== path[index]);
      }
      chain.push(field(top.parent, 'field')?.text ?? '');
      top = top.parent;
    }
    const diverges = chain.some((segment, index) => index < path.length && segment !== path[index]);
    if (diverges || chain.length > path.length) return true;
    const parent = top.parent;
    if (chain.length < path.length) {
      // The variable or an enclosing struct used as a value: reads of a field such as `cfg.Server.Addr` are the only
      // mentions known not to reach the field.
      return false;
    }
    if (parent?.type === 'expression_list' && parent.parent?.type === 'assignment_statement' &&
      field(parent.parent, 'left')?.equals(parent)) {
      const statement = parent.parent;
      if (field(statement, 'operator')?.text !== '=') return false;
      const left = children(parent);
      const right = children(field(statement, 'right'));
      if (left.length !== right.length) return false;
      return this.emptyDefault(right[left.findIndex(node => node.equals(top))], file);
    }
    if (parent?.type === 'unary_expression' && field(parent, 'operator')?.text === '&') return this.flagVariable(parent, file);
    if (parent?.type === 'inc_statement' || parent?.type === 'dec_statement') return false;
    return true;
  }

  // `cmd.Flags().StringVar(&cfg.Field, "name", "", usage)` or StringVarP with a literal "" default.
  private flagVariable(address: Node, file: GoFile) {
    const list = address.parent;
    const call = list?.parent;
    if (list?.type !== 'argument_list' || call?.type !== 'call_expression') return false;
    const callee = field(call, 'function');
    const method = callee?.type === 'selector_expression' ? field(callee, 'field')?.text : undefined;
    const args = children(list);
    if (!args[0]?.equals(address) || (method !== 'StringVar' && method !== 'StringVarP')) return false;
    const fallback = unwrap(args[method === 'StringVar' ? 2 : 3]);
    return [...file.imports.values()].some(path => path === 'github.com/spf13/pflag' || path === 'github.com/spf13/cobra' ||
      path === 'flag') && !!fallback && /string_literal$/.test(fallback.type) && goString(fallback.text) === '';
  }

  private emptyDefault(node: Node | undefined, file: GoFile, depth = 0): boolean {
    node = unwrap(node);
    if (!node || depth > 8) return false;
    if (node.type === 'interpreted_string_literal' || node.type === 'raw_string_literal') return goString(node.text) === '';
    if (node.type === 'identifier') return this.localDefault(node, file, depth);
    if (node.type !== 'call_expression') return false;
    const callee = field(node, 'function');
    const args = children(field(node, 'arguments'));
    if (callee?.type !== 'selector_expression') return false;
    const operand = field(callee, 'operand');
    const method = field(callee, 'field')?.text ?? '';
    const imported = operand?.type === 'identifier' ? file.imports.get(operand.text) : undefined;
    if (imported === 'os' && method === 'Getenv') return true;
    if (imported === 'strings' && trims.has(method)) return this.emptyDefault(args[0], file, depth + 1);
    // urfave/cli: c.String("name") on the parsed command line, for a StringFlag declared once with no or an empty Value.
    if (!imported && method === 'String' && args.length === 1 && [...file.imports.values()].some(path => urfaveModule.test(path))) {
      const name = unwrap(args[0]);
      if (!name || !/string_literal$/.test(name.type)) return false;
      const declared = this.flagDefaults().get(goString(name.text) ?? '');
      if (declared?.length !== 1) return false;
      const fallback = declared[0];
      return fallback === 'absent' || /string_literal$/.test(fallback.type) && goString(fallback.text) === '';
    }
    return false;
  }

  // A local assigned once, by its declaration, in the function enclosing the use.
  private localDefault(identifier: Node, file: GoFile, depth: number) {
    let fn: Node | undefined;
    for (let current: Node | null = identifier.parent; current && !fn; current = current.parent) {
      if (functions.has(current.type)) fn = current;
    }
    if (!fn) return false;
    const writes: Node[] = [];
    walk(fn, node => {
      if (node.type === 'short_var_declaration' || node.type === 'assignment_statement' || node.type === 'var_spec' ||
        node.type === 'range_clause' || node.type === 'parameter_declaration') {
        const names = [...fields(node, 'name'), ...children(field(node, 'left'))];
        if (names.some(name => name.text === identifier.text)) writes.push(node);
      }
      if (node.type === 'unary_expression' && field(node, 'operator')?.text === '&' && field(node, 'operand')?.text === identifier.text) {
        writes.push(node);
      }
    });
    if (writes.length !== 1 || writes[0].type !== 'short_var_declaration') return false;
    const left = children(field(writes[0], 'left'));
    const right = children(field(writes[0], 'right'));
    return left.length === 1 && right.length === 1 && this.emptyDefault(right[0], file, depth + 1);
  }

  // Name → Value of every urfave/cli StringFlag literal ('absent' when it sets none). A comma list names aliases (v1).
  private flagDefaults() {
    if (this.flags) return this.flags;
    const flags = new Map<string, (Node | 'absent')[]>();
    for (const file of this.packages.files) {
      walk(file.tree.rootNode, node => {
        if (node.type !== 'composite_literal') return;
        const type = field(node, 'type');
        if (type?.type !== 'qualified_type' || field(type, 'name')?.text !== 'StringFlag' ||
          !urfaveModule.test(file.imports.get(field(type, 'package')?.text ?? '') ?? '')) return;
        let name: string | undefined;
        let fallback: Node | 'absent' = 'absent';
        for (const element of children(field(node, 'body'))) {
          if (element.type !== 'keyed_element') continue;
          const key = children(field(element, 'key'))[0]?.text ?? field(element, 'key')?.text;
          const value = unwrap(children(field(element, 'value'))[0] ?? field(element, 'value'));
          if (key === 'Name' && value && /string_literal$/.test(value.type)) name = goString(value.text);
          if (key === 'Value' && value) fallback = value;
        }
        for (const alias of name?.split(',').map(part => part.trim()).filter(Boolean) ?? []) {
          flags.set(alias, [...flags.get(alias) ?? [], fallback]);
        }
      });
    }
    this.flags = flags;
    return flags;
  }

  // Whether a path of fields from a type expression ends at a string field.
  private stringField(file: GoFile, type: Node | undefined, path: string[]): boolean {
    let current = type;
    let owner = file;
    let index = 0;
    for (let steps = 0; steps < 64; steps++) {
      while (current?.type === 'pointer_type') current = children(current)[0];
      if (current && (current.type === 'type_identifier' || current.type === 'qualified_type')) {
        if (index === path.length && current.type === 'type_identifier' && current.text === 'string' &&
          !this.packages.typeNodes.has(`${owner.pkg}#string`)) return true;
        const declared = this.packages.typeNodes.get(this.packages.resolveType(this.packages.typeKey(owner, current)));
        if (!declared) return false;
        owner = declared.file;
        current = declared.node;
        continue;
      }
      if (index === path.length || current?.type !== 'struct_type') return false;
      const matches = children(children(current)[0]).filter(member =>
        member.type === 'field_declaration' && fields(member, 'name').some(name => name.text === path[index]));
      if (matches.length !== 1) return false;
      current = field(matches[0], 'type') ?? undefined;
      index++;
    }
    return false;
  }
}
