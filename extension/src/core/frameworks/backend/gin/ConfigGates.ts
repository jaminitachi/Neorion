import { readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Node } from 'web-tree-sitter';
import { children, field, fields, goString } from '../treesitter/GoSyntax';
import type { Binding, GoFile, GoPackages } from './GoPackages';
import { StartEnvironment } from '../StartEnvironment';

// A boolean `if` condition that reads one field of a configuration struct, evaluated at the app's default
// configuration: the file a literal (or flag default) path names, decoded the way the loader decodes it.
// `value` is the configuration value and `taken` whether the condition holds at that value.
// `code` marks a gate decided by values set in code (literal struct defaults, viper.SetDefault without a config file,
// flag defaults, unset environment variables): `when` is the condition text, and the reason names each layer it decides.
export type ConfigGate = { value: boolean; taken: boolean; reason: string; code?: boolean; when?: string };
// A value at the default configuration, and whether environment variables, flags or configuration may change it.
// `from` names the run script or env file that set a variable read.
type Default = { value: boolean | string | number; env: boolean; from?: string };
const sources = (...parts: (Default | undefined)[]) => {
  const found = [...new Set(parts.flatMap(part => part?.from ? part.from.split('; ') : []))];
  return found.length ? found.join('; ') : undefined;
};

type Style = 'viper' | 'yaml' | 'json';
// A decode of a configuration file into Go values: viper.Unmarshal(Key), yaml.Unmarshal or json.Unmarshal.
type LoadSite = { style: Style; file: GoFile; fn?: Node; source?: string; viper?: string; checked?: Map<string, boolean | undefined> };
// A Go value a load site fills, at a key path of the file. `zero` holds when its value before decoding is the zero value.
type Instance = { site: LoadSite; prefix: string[]; zero: boolean };
type YNode = { kind: 'map'; entries: Map<string, YNode | 'dup'> } | { kind: 'scalar'; text: string; quoted: boolean } | { kind: 'opaque' };
type ViperCall = { method: string; args: Node[]; file: GoFile; node: Node };

const viperModule = 'github.com/spf13/viper';
const decoders = new Map<string, Style>([
  ['gopkg.in/yaml.v2', 'yaml'], ['gopkg.in/yaml.v3', 'yaml'], ['github.com/goccy/go-yaml', 'yaml'],
  ['encoding/json', 'json'], ['sigs.k8s.io/yaml', 'json'], ['github.com/ghodss/yaml', 'json']
]);
// viper.SupportedExts, in the order viper searches a config path for a config name.
const viperExts = ['json', 'toml', 'yaml', 'yml', 'properties', 'props', 'prop', 'hcl', 'tfvars', 'dotenv', 'env', 'ini'];
// Viper calls that read configuration from somewhere this evaluation does not follow.
const viperOpaque = new Set(['MergeInConfig', 'ReadConfig', 'MergeConfig', 'MergeConfigMap', 'ReadRemoteConfig', 'WatchRemoteConfig',
  'SetFs', 'BindPFlags', 'BindFlagValues', 'BindFlagValue', 'AddRemoteProvider', 'AddSecureRemoteProvider', 'RegisterAlias',
  'SetConfigPermissions', 'Sub', 'ReadInConfigFrom']);
const functions = new Set(['function_declaration', 'method_declaration', 'func_literal']);
const declaring = new Set(['short_var_declaration', 'var_spec', 'const_spec', 'parameter_declaration', 'variadic_parameter_declaration',
  'range_clause', 'receive_statement', 'type_switch_statement']);
const trueWords = new Set(['true', 'True', 'TRUE']);
const falseWords = new Set(['false', 'False', 'FALSE']);

function walk(root: Node, visit: (node: Node) => void) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    visit(node);
    for (let index = node.namedChildCount - 1; index >= 0; index--) stack.push(node.namedChild(index)!);
  }
}

const unwrap = (node: Node | undefined): Node | undefined =>
  node?.type === 'parenthesized_expression' ? unwrap(children(node)[0]) : node;
const addressOf = (node: Node | undefined) =>
  node?.type === 'unary_expression' && field(node, 'operator')?.text === '&' ? unwrap(field(node, 'operand')) : undefined;
const nodeKey = (file: GoFile, node: Node) => `${file.path}:${node.startIndex}:${node.endIndex}`;

export class ConfigGates {
  private scanned = false;
  private readonly instances = new Map<string, Instance[]>();
  private readonly viperCalls = new Map<string, ViperCall[]>();
  private readonly viperSources = new Map<string, { source?: string }>();
  // Nodes of load sites and mapping literals that may legitimately take the address of a loaded global.
  private readonly allowed = new Set<string>();
  private readonly allowedWrites = new Set<string>();
  private readonly configs = new Map<string, YNode | undefined>();
  private readonly cache = new Map<string, ConfigGate | undefined>();
  // Every call, assignment, address-of and composite literal in the analyzed source, collected once.
  private readonly calls: { file: GoFile; node: Node }[] = [];
  private readonly writes: { file: GoFile; node: Node }[] = [];
  private readonly addresses: { file: GoFile; node: Node }[] = [];
  private readonly literals: { file: GoFile; node: Node }[] = [];
  private readonly variables: { file: GoFile; node: Node }[] = [];

  constructor(private readonly packages: GoPackages) {}

  evaluate(condition: Node, file: GoFile): ConfigGate | undefined {
    const key = nodeKey(file, condition);
    if (!this.cache.has(key)) {
      let result: ConfigGate | undefined;
      try {
        result = this.resolve(condition, file);
        if (!result) {
          const found = this.defaultValue(condition, file, 0);
          if (found?.env && typeof found.value === 'boolean') {
            result = { value: found.value, taken: found.value, reason: '', code: true,
              when: condition.text.replace(/\s+/g, ' ') + (found.from ? `; ${found.from}` : '') };
          }
        }
      } catch {
        result = undefined;
      }
      this.cache.set(key, result);
    }
    return this.cache.get(key);
  }

  private resolve(condition: Node, file: GoFile): ConfigGate | undefined {
    let negated = false;
    let node = unwrap(condition);
    while (node?.type === 'unary_expression' && field(node, 'operator')?.text === '!') {
      negated = !negated;
      node = unwrap(field(node, 'operand'));
    }
    const segments: string[] = [];
    while (node?.type === 'selector_expression') {
      segments.unshift(field(node, 'field')?.text ?? '');
      node = unwrap(field(node, 'operand'));
    }
    if (node?.type !== 'identifier' || !segments.length || segments.some(segment => !segment)) return;
    this.scan();
    const root = node.text;
    const local = this.local(root, node);
    if (local === 'ambiguous') return;
    let globalKey: string | undefined;
    let path = segments;
    let display: string[];
    if (!local && file.imports.has(root)) {
      globalKey = `${file.imports.get(root)}#${segments[0]}`;
      path = segments.slice(1);
      display = segments.length > 2 ? segments.slice(1) : segments;
    } else if (!local) {
      globalKey = `${file.pkg}#${root}`;
      display = segments.length > 1 ? segments : [root, ...segments];
    } else display = segments;
    if (!path.length) return;
    let resolved: { site: LoadSite; keys: string[]; absentOk: boolean[]; zero: boolean } | undefined;
    if (globalKey) {
      const binding = this.packages.globals.get(globalKey);
      if (!binding || binding.node.type !== 'var_spec' || this.packages.variant.has(globalKey) || !this.globalSafe(globalKey, binding)) return;
      const loaded = this.instances.get(`var:${globalKey}`);
      if (loaded) {
        if (loaded.length !== 1) return;
        const type = this.bindingType(binding);
        resolved = type ? this.fields(type, path, loaded[0]) : undefined;
      } else {
        const type = this.bindingType(binding);
        resolved = type ? this.typed(type, path, false) : undefined;
      }
    } else {
      const fn = this.enclosing(node)[0];
      if (!fn || this.reassigned(fn, root)) return;
      const type = this.declType(file, local!, root);
      // A value parameter or local of the loaded type is a copy of a loaded value; a pointer one points at it.
      resolved = type ? this.typed(type, path, true) : undefined;
    }
    if (resolved && !resolved.site.source && resolved.site.viper && this.viperUnread(resolved.site.viper)) {
      // Viper without a configuration file: a key is its SetDefault value, else the zero value (env may set it).
      const fallback = this.viperKeys(resolved.site, resolved.keys);
      if (fallback === 'unknown' || this.fieldWritten(path)) return;
      // A variable viper reads for the key set at the default configuration is not decoded here.
      const bound = this.viperEnv(resolved.site.viper, resolved.keys.join('.'));
      if (!bound || bound.value !== '') return;
      if (fallback === undefined && (!resolved.zero || resolved.absentOk.some(ok => !ok))) return;
      const value = fallback ?? false;
      const text = (negated ? '!' : '') + [root, ...segments].join('.');
      return { value, taken: negated ? !value : value, reason: '', code: true, when: text };
    }
    if (!resolved?.site.source) return;
    if (this.fieldWritten(path)) return;
    const document = this.config(resolved.site.source);
    if (!document) return;
    const found = this.lookup(document, resolved.keys, resolved.site.style);
    let value: boolean | undefined;
    if (found === 'absent' || typeof found === 'number') {
      const depth = found === 'absent' ? resolved.keys.length - 1 : found;
      // A missing section leaves its struct field at its initial value; a missing pointer section stays nil.
      if (!resolved.zero || resolved.absentOk.slice(depth).some(ok => !ok)) return;
      value = false;
    } else value = found;
    if (resolved.site.style === 'viper') {
      const fallback = this.viperKeys(resolved.site, resolved.keys);
      if (fallback === 'unknown') return;
      if (found === 'absent' || typeof found === 'number') {
        if (fallback !== undefined) value = fallback;
      }
    }
    if (value === undefined) return;
    const name = display.join('.');
    return { value, taken: negated ? !value : value, reason: `config gate ${name} ${value ? 'on' : 'off'} in ${resolved.site.source}` };
  }

  // A local or parameter of a struct type that exactly one load site fills, possibly through fields of other types.
  // Values of that type made anywhere else (literals, new, plain var declarations) could be the one the gate reads.
  private typed(type: string, path: string[], local: boolean) {
    let current = type;
    // A global of a loaded type that no load site fills is a different value. A local one may hold the loaded value.
    let pointer = local;
    for (let index = 0; index < path.length; index++) {
      const loaded = this.instances.get(`type:${current}`);
      if (loaded) {
        if (loaded.length !== 1 || !pointer || this.constructed(current, loaded[0].site)) return;
        return this.fields(current, path.slice(index), loaded[0]);
      }
      const member = this.member(current, path[index], 'viper');
      if (!member?.named) return;
      current = member.named;
      pointer = member.pointer;
    }
  }

  // Walks the gate's fields from a loaded struct type, mapping each to its configuration key.
  private fields(type: string, path: string[], instance: Instance) {
    const keys = [...instance.prefix];
    // Whether each depth holds a pointer section. A key missing at depth d leaves that field, and every field under
    // it, at its initial value: readable as false only when no pointer section lies at or below d.
    const pointers: boolean[] = instance.prefix.map(() => false);
    let current: string | { node?: Node; file?: GoFile } = type;
    for (let index = 0; index < path.length; index++) {
      const member = this.member(current, path[index], instance.site.style);
      if (!member) return;
      keys.push(member.key);
      pointers.push(member.pointer);
      if (index === path.length - 1) {
        if (member.pointer || member.typeNode?.type !== 'type_identifier' || member.typeNode.text !== 'bool' ||
          this.packages.typeNodes.has(`${member.file.pkg}#bool`)) return;
      } else {
        current = member.named ?? { node: member.typeNode, file: member.file };
        if (!member.named && member.typeNode?.type !== 'struct_type') return;
      }
    }
    const absentOk: boolean[] = [];
    let ok = true;
    for (let index = pointers.length - 1; index >= 0; index--) {
      ok = ok && !pointers[index];
      absentOk[index] = ok;
    }
    return { site: instance.site, keys, absentOk, zero: instance.zero };
  }

  // A struct member by name: its configuration key in a style, its type, and the named struct type it holds.
  private member(type: string | { node?: Node; file?: GoFile }, name: string, style: Style) {
    let structNode: Node | undefined;
    let file: GoFile | undefined;
    if (typeof type === 'string') {
      const declaration = this.packages.typeNodes.get(this.packages.resolveType(type));
      structNode = declaration?.node;
      file = declaration?.file;
    } else {
      structNode = type.node;
      file = type.file;
    }
    if (structNode?.type !== 'struct_type' || !file) return;
    const matches = children(children(structNode)[0]).filter(member =>
      member.type === 'field_declaration' && fields(member, 'name').some(node => node.text === name));
    if (matches.length !== 1) return;
    const declaration = matches[0];
    const tag = field(declaration, 'tag');
    const tags = tag ? goString(tag.text) : '';
    if (tags === undefined) return;
    const key = this.key(name, tags, style);
    if (!key) return;
    let typeNode = field(declaration, 'type');
    let pointer = false;
    while (typeNode?.type === 'pointer_type') {
      pointer = true;
      typeNode = children(typeNode)[0];
    }
    const typed = typeNode && (typeNode.type === 'type_identifier' || typeNode.type === 'qualified_type') ?
      this.packages.resolveType(this.packages.typeKey(file, typeNode)) : undefined;
    const isStruct = typed ? this.packages.typeNodes.get(typed)?.node.type === 'struct_type' : false;
    return { key, typeNode, pointer, file, named: isStruct ? typed : undefined };
  }

  // The key a decoder uses for a struct field: its tag name, else the field name (lower-cased by yaml).
  private key(name: string, tags: string, style: Style) {
    const tagName = style === 'viper' ? 'mapstructure' : style;
    const match = new RegExp(`(?:^|\\s)${tagName}:"([^"]*)"`).exec(tags);
    const [value, ...options] = (match?.[1] ?? '').split(',');
    if (value === '-' || options.some(option => ['inline', 'squash', 'remain'].includes(option))) return;
    if (value) return value;
    return style === 'yaml' ? name.toLowerCase() : name;
  }

  // Configuration lookup. A missing key returns 'absent' (missing last key) or the depth of the first missing key.
  private lookup(document: YNode, keys: string[], style: Style): boolean | 'absent' | number | undefined {
    let node: YNode = document;
    for (let depth = 0; depth < keys.length; depth++) {
      if (node.kind !== 'map') return;
      const wanted = keys[depth];
      const insensitive = style !== 'yaml';
      if (style === 'viper' && wanted.includes('.')) return;
      const matches = [...node.entries].filter(([key]) => insensitive ? key.toLowerCase() === wanted.toLowerCase() : key === wanted);
      if (style === 'viper' && [...node.entries.keys()].some(key => key.includes('.'))) return;
      const exact = matches.filter(([key]) => key === wanted);
      const chosen = style === 'json' && exact.length === 1 ? exact : matches;
      if (chosen.length > 1) return;
      if (!chosen.length) return depth === keys.length - 1 ? 'absent' : depth;
      const next = chosen[0][1];
      if (next === 'dup') return;
      node = next;
    }
    if (node.kind !== 'scalar' || node.quoted) return;
    if (trueWords.has(node.text)) return true;
    if (falseWords.has(node.text)) return false;
  }

  private config(source: string) {
    if (!this.configs.has(source)) {
      let document: YNode | undefined;
      try {
        const text = readFileSync(join(this.packages.root, source), 'utf8');
        document = /\.json$/i.test(source) ? fromJson(JSON.parse(text)) : parseYaml(text);
      } catch {
        document = undefined;
      }
      this.configs.set(source, document);
    }
    return this.configs.get(source);
  }

  // Viper keys set in code. A literal SetDefault of the gate's key supplies the value of a missing key; any other
  // default, override, alias or binding that may touch the key (or a computed key) leaves the gate unresolved.
  private viperKeys(site: LoadSite, keys: string[]): boolean | undefined | 'unknown' {
    const full = keys.join('.').toLowerCase();
    let fallback: boolean | undefined;
    for (const call of this.viperCalls.get(site.viper!) ?? []) {
      if (!['SetDefault', 'Set', 'BindEnv', 'BindPFlag'].includes(call.method)) continue;
      const key = this.text(call.args[0], call.file, 0)?.toLowerCase();
      if (key === undefined) return 'unknown';
      if (key === full && call.method === 'SetDefault') {
        const value = unwrap(call.args[1]);
        if (value?.type !== 'true' && value?.type !== 'false') return 'unknown';
        fallback = value.type === 'true';
      } else if (key === full || full.startsWith(key + '.') || key.startsWith(full + '.')) return 'unknown';
    }
    return fallback;
  }

  private scan() {
    if (this.scanned) return;
    this.scanned = true;
    for (const file of this.packages.files) {
      walk(file.tree.rootNode, node => {
        switch (node.type) {
          case 'call_expression': this.calls.push({ file, node }); break;
          case 'assignment_statement': case 'inc_statement': case 'dec_statement': this.writes.push({ file, node }); break;
          case 'unary_expression': if (field(node, 'operator')?.text === '&') this.addresses.push({ file, node }); break;
          case 'composite_literal': this.literals.push({ file, node }); break;
          case 'var_spec': this.variables.push({ file, node }); break;
        }
      });
    }
    const sites: { site: LoadSite; target?: Node; prefix: string[] }[] = [];
    for (const { file, node } of this.calls) {
      const callee = unwrap(field(node, 'function'));
      if (callee?.type !== 'selector_expression') continue;
      const operand = unwrap(field(callee, 'operand'));
      const method = field(callee, 'field')?.text ?? '';
      const args = children(field(node, 'arguments'));
      const viper = operand && this.viperInstance(operand, file);
      if (viper) {
        const list = this.viperCalls.get(viper) ?? [];
        list.push({ method, args, file, node });
        this.viperCalls.set(viper, list);
        const fn = this.enclosing(node)[0];
        if (method === 'Unmarshal' || method === 'UnmarshalExact') {
          sites.push({ site: { style: 'viper', file, fn, viper }, target: args[0], prefix: [] });
        } else if (method === 'UnmarshalKey') {
          const key = this.text(args[0], file, 0);
          sites.push({ site: { style: 'viper', file, fn, viper }, target: key === undefined ? undefined : args[1],
            prefix: key ? key.split('.') : [] });
        }
        continue;
      }
      const style = operand?.type === 'identifier' && !this.local(operand.text, operand) ?
        decoders.get(importPath(file, operand.text) ?? '') : undefined;
      if (style && method === 'Unmarshal') {
        const fn = this.enclosing(node)[0];
        sites.push({ site: { style, file, fn, source: this.readSource(args[0], file) }, target: args[1], prefix: [] });
      }
    }
    for (const { site, target, prefix } of sites) {
      if (site.viper) site.source = this.viperSource(site.viper);
      if (target) this.target(target, site, prefix);
      else this.register('unknown', { site, prefix, zero: false });
    }
  }

  private register(key: string, instance: Instance) {
    const list = this.instances.get(key) ?? [];
    list.push(instance);
    this.instances.set(key, list);
  }

  // Records the values a decode fills: a global, a local of a struct type, or a literal that maps fields to globals.
  private target(target: Node, site: LoadSite, prefix: string[]) {
    this.allowed.add(nodeKey(site.file, target));
    const inner = addressOf(target) ?? unwrap(target)!;
    if (inner.type === 'composite_literal') {
      const type = this.typeKey(site.file, field(inner, 'type'));
      if (type) this.register(`type:${type}`, { site, prefix, zero: !children(field(inner, 'body')).length });
      this.mapping(inner, site.file, site, prefix, type);
      return;
    }
    const global = this.globalOf(inner, site.file);
    if (global) {
      const binding = this.packages.globals.get(global)!;
      const type = this.bindingType(binding);
      let value = unwrap(binding.value);
      const assigned = this.writes.filter(write => this.writtenNames(write).some(name => this.globalOf(name, write.file) === global));
      if (!value && assigned.length === 1 && site.fn && this.within(assigned[0].node, site.fn)) {
        value = unwrap(children(field(assigned[0].node, 'right'))[0]);
        this.allowedWrites.add(nodeKey(assigned[0].file, assigned[0].node));
      }
      const literal = addressOf(value) ?? value;
      const zero = !value || this.zeroValue(literal);
      const instance = { site, prefix, zero };
      this.register(`var:${global}`, instance);
      if (type) this.register(`type:${type}`, instance);
      if (literal?.type === 'composite_literal') this.mapping(literal, assigned.length === 1 && !binding.value ? assigned[0].file : binding.file, site, prefix, type);
      return;
    }
    if (inner.type === 'identifier') {
      const decl = this.local(inner.text, inner);
      if (!decl || decl === 'ambiguous' || !site.fn || this.reassigned(site.fn, inner.text)) {
        this.register('unknown', { site, prefix, zero: false });
        return;
      }
      const value = this.declValue(decl, inner.text);
      const type = this.declType(site.file, decl, inner.text);
      const literal = addressOf(value) ?? unwrap(value);
      const zero = !value || this.zeroValue(literal);
      if (type) this.register(`type:${type}`, { site, prefix, zero });
      if (literal?.type === 'composite_literal') this.mapping(literal, site.file, site, prefix, type);
    }
  }

  // `&Settings{App: AppConfig, Https: &HttpsConfig}`: each keyed field naming a global fills that global at its key.
  private mapping(literal: Node, file: GoFile, site: LoadSite, prefix: string[], type: string | undefined) {
    if (!type) return;
    for (const element of children(field(literal, 'body'))) {
      if (element.type !== 'keyed_element') continue;
      const [keyNode, valueNode] = children(element).map(child => children(child)[0] ?? child);
      if (keyNode?.type !== 'identifier' && keyNode?.type !== 'field_identifier') continue;
      const member = this.member(type, keyNode.text, site.style);
      if (!member) continue;
      const value = addressOf(valueNode) ?? unwrap(valueNode);
      if (!value) continue;
      if (value.type === 'composite_literal') {
        this.mapping(value, file, site, [...prefix, member.key], member.named);
        continue;
      }
      const global = this.globalOf(value, file);
      if (!global) continue;
      this.allowed.add(nodeKey(file, valueNode));
      const binding = this.packages.globals.get(global)!;
      const initial = addressOf(unwrap(binding.value)) ?? unwrap(binding.value);
      const instance = { site, prefix: [...prefix, member.key], zero: !binding.value || this.zeroValue(initial) };
      this.register(`var:${global}`, instance);
      const globalType = this.bindingType(binding);
      if (globalType) this.register(`type:${globalType}`, instance);
    }
  }

  private zeroValue(node: Node | undefined) {
    if (!node) return true;
    if (node.type === 'composite_literal') return !children(field(node, 'body')).length;
    return node.type === 'call_expression' && unwrap(field(node, 'function'))?.text === 'new';
  }

  // A viper instance: the package-level viper, or a variable holding viper.New() that is used only as a receiver.
  private viperInstance(operand: Node, file: GoFile): string | undefined {
    if (operand.type !== 'identifier' && operand.type !== 'selector_expression') return;
    if (operand.type === 'identifier' && file.imports.get(operand.text) === viperModule && !this.local(operand.text, operand)) return 'viper';
    const isNew = (value: Node | undefined) => {
      const call = unwrap(value);
      const callee = call?.type === 'call_expression' ? unwrap(field(call, 'function')) : undefined;
      const pkg = callee?.type === 'selector_expression' ? unwrap(field(callee, 'operand')) : undefined;
      return pkg?.type === 'identifier' && file.imports.get(pkg.text) === viperModule && field(callee!, 'field')?.text === 'New';
    };
    if (operand.type === 'identifier') {
      const decl = this.local(operand.text, operand);
      if (decl === 'ambiguous') return;
      if (!decl) return this.viperGlobal(operand, file);
      if (!isNew(this.declValue(decl, operand.text))) return;
      const key = `${file.path}@${decl.startIndex}:${operand.text}`;
      this.viperLocals.set(key, { decl, name: operand.text });
      return key;
    }
    return this.viperGlobal(operand, file);
  }

  private readonly viperLocals = new Map<string, { decl: Node; name: string }>();

  private viperGlobal(operand: Node, file: GoFile) {
    const global = this.globalOf(operand, file);
    if (!global) return;
    const binding = this.packages.globals.get(global)!;
    const call = unwrap(binding.value);
    const callee = call?.type === 'call_expression' ? unwrap(field(call, 'function')) : undefined;
    const pkg = callee?.type === 'selector_expression' ? unwrap(field(callee, 'operand')) : undefined;
    return pkg?.type === 'identifier' && binding.file.imports.get(pkg.text) === viperModule && field(callee!, 'field')?.text === 'New' ?
      global : undefined;
  }

  // The configuration file one viper instance reads: exactly one SetConfigFile, or one AddConfigPath with one
  // SetConfigName naming exactly one existing file, followed by ReadInConfig and nothing that merges other sources.
  private viperSource(viper: string) {
    const cached = this.viperSources.get(viper);
    if (cached) return cached.source;
    const entry: { source?: string } = {};
    this.viperSources.set(viper, entry);
    const calls = this.viperCalls.get(viper) ?? [];
    const named = (method: string) => calls.filter(call => call.method === method);
    if (calls.some(call => viperOpaque.has(call.method)) || !named('ReadInConfig').length) return;
    if (viper === 'viper' && this.calls.some(({ file, node }) => {
      const callee = unwrap(field(node, 'function'));
      const operand = callee?.type === 'selector_expression' ? unwrap(field(callee, 'operand')) : undefined;
      return operand?.type === 'identifier' && file.imports.get(operand.text) === viperModule && field(callee!, 'field')?.text === 'GetViper';
    })) return;
    if (viper !== 'viper' && !this.receiverOnly(viper)) return;
    const types = named('SetConfigType');
    if (types.length > 1) return;
    const type = types.length ? this.text(types[0].args[0], types[0].file, 0) : '';
    if (type === undefined) return;
    const files = named('SetConfigFile');
    const paths = named('AddConfigPath');
    const names = named('SetConfigName');
    let source: string | undefined;
    if (files.length === 1 && !paths.length && !names.length) {
      source = this.existing(this.text(files[0].args[0], files[0].file, 0));
    } else if (!files.length && paths.length === 1 && names.length === 1) {
      const directory = this.text(paths[0].args[0], paths[0].file, 0);
      const name = this.text(names[0].args[0], names[0].file, 0);
      if (directory === undefined || !name) return;
      const found = [...viperExts.map(ext => `${name}.${ext}`), ...type ? [name] : []]
        .map(candidate => this.existing(posix.join(directory, candidate))).filter(Boolean);
      if (found.length !== 1) return;
      source = found[0];
    }
    if (!source) return;
    const format = (type || source.split('.').pop() || '').toLowerCase();
    if (!['yaml', 'yml', 'json'].includes(format)) return;
    entry.source = source;
    return source;
  }

  // Whether a variable holding a viper instance is only ever used as the receiver of a method call.
  private receiverOnly(viper: string) {
    const local = this.viperLocals.get(viper);
    const name = local?.name ?? viper.slice(viper.indexOf('#') + 1);
    const scope = local && this.enclosing(local.decl)[0];
    if (local && !scope) return false;
    for (const file of this.packages.files) {
      if (scope && file.tree !== scope.tree) continue;
      let ok = true;
      walk(scope ?? file.tree.rootNode, node => {
        if (!ok || node.type !== 'identifier' || node.text !== name) return;
        const parent = node.parent;
        if (parent?.type === 'selector_expression' && field(parent, 'operand')?.equals(node) && parent.parent?.type === 'call_expression') return;
        if (parent && declaring.has(parent.type)) return;
        if (parent?.type === 'expression_list' && parent.parent && declaring.has(parent.parent.type)) return;
        ok = false;
      });
      if (!ok) return false;
    }
    return true;
  }

  // A literal path (after flag defaults and caller arguments) that names an existing file inside the module.
  private existing(path: string | undefined) {
    if (!path || posix.isAbsolute(path) || path.includes('\\')) return;
    const normalized = posix.normalize(path);
    if (normalized.startsWith('..')) return;
    try {
      return statSync(join(this.packages.root, normalized)).isFile() ? normalized : undefined;
    } catch {
      return undefined;
    }
  }

  // `data, err := os.ReadFile(path)` before `yaml.Unmarshal(data, &cfg)`.
  private readSource(data: Node | undefined, file: GoFile) {
    const node = unwrap(data);
    if (node?.type !== 'identifier') return;
    const decl = this.local(node.text, node);
    const fn = this.enclosing(node)[0];
    if (!decl || decl === 'ambiguous' || !fn || this.reassigned(fn, node.text)) return;
    const value = this.declValue(decl, node.text);
    const call = unwrap(value);
    const callee = call?.type === 'call_expression' ? unwrap(field(call, 'function')) : undefined;
    const pkg = callee?.type === 'selector_expression' ? unwrap(field(callee, 'operand')) : undefined;
    const path = pkg?.type === 'identifier' ? file.imports.get(pkg.text) : undefined;
    if (!((path === 'os' || path === 'io/ioutil') && field(callee!, 'field')?.text === 'ReadFile')) return;
    const source = this.existing(this.text(children(field(call!, 'arguments'))[0], file, 0));
    return source && /\.(?:ya?ml|json)$/i.test(source) ? source : undefined;
  }

  // A string a path or key expression always has at default flags: literals, constants, joins, flag defaults and
  // the argument of the single call of a function whose parameter it is.
  private text(node: Node | undefined, file: GoFile, depth: number): string | undefined {
    node = unwrap(node);
    if (!node || depth > 6) return;
    switch (node.type) {
      case 'interpreted_string_literal':
        return node.text.includes('\\') ? undefined : goString(node.text);
      case 'raw_string_literal':
        return goString(node.text);
      case 'binary_expression': {
        if (field(node, 'operator')?.text !== '+') return;
        const left = this.text(field(node, 'left'), file, depth + 1);
        const right = this.text(field(node, 'right'), file, depth + 1);
        return left === undefined || right === undefined ? undefined : left + right;
      }
      case 'call_expression': {
        const callee = unwrap(field(node, 'function'));
        const pkg = callee?.type === 'selector_expression' ? unwrap(field(callee, 'operand')) : undefined;
        const path = pkg?.type === 'identifier' && !this.local(pkg.text, pkg) ? file.imports.get(pkg.text) : undefined;
        if ((path !== 'path/filepath' && path !== 'path') || field(callee!, 'field')?.text !== 'Join') return;
        const parts = children(field(node, 'arguments')).map(arg => this.text(arg, file, depth + 1));
        return parts.some(part => part === undefined) ? undefined : posix.join(...parts as string[]);
      }
      case 'unary_expression': {
        if (field(node, 'operator')?.text !== '*') return;
        const pointer = unwrap(field(node, 'operand'));
        if (pointer?.type !== 'identifier' && pointer?.type !== 'selector_expression') return;
        const value = this.flagPointer(pointer, file);
        return value && this.text(value.node, value.file, depth + 1);
      }
      case 'identifier':
      case 'selector_expression': {
        if (node.type === 'identifier') {
          const decl = this.local(node.text, node);
          if (decl === 'ambiguous') return;
          if (decl) return this.localText(decl, node, file, depth);
        }
        const global = this.globalOf(node, file, true);
        if (!global) return;
        const binding = this.packages.globals.get(global)!;
        if (binding.node.type === 'const_spec') return this.text(binding.value, binding.file, depth + 1);
        if (this.writes.some(write => this.writtenNames(write).some(name => this.globalOf(name, write.file) === global))) return;
        // `StringVar(&path, "config", "configs/app.yaml", usage)`: the flag default is the value without the flag.
        const bindings = this.addresses.filter(({ file: at, node: address }) => this.globalOf(addressOf(address)!, at) === global);
        if (!bindings.length) return binding.value ? this.text(binding.value, binding.file, depth + 1) : undefined;
        if (bindings.length !== 1 || binding.value) return;
        const flag = this.flagDefault(bindings[0].node);
        return flag && this.text(flag, bindings[0].file, depth + 1);
      }
    }
  }

  private localText(decl: Node, node: Node, file: GoFile, depth: number) {
    const fn = this.enclosing(node).find(candidate => this.within(decl, candidate));
    if (!fn || this.reassigned(fn, node.text)) return;
    if (decl.type === 'parameter_declaration') {
      const argument = this.argument(fn, decl, node.text);
      return argument && this.text(argument.node, argument.file, depth + 1);
    }
    if (decl.type !== 'var_spec' && decl.type !== 'short_var_declaration') return;
    const addressed = this.addresses.some(({ node: address }) => this.within(address, fn) &&
      addressOf(address)?.type === 'identifier' && addressOf(address)!.text === node.text);
    if (addressed) return;
    return this.text(this.declValue(decl, node.text), file, depth + 1);
  }

  // The argument a function's only call passes for one of its parameters. Functions used as values have unknown callers.
  private argument(fn: Node, decl: Node, name: string) {
    if (fn.type !== 'function_declaration') return;
    const parameters = children(field(fn, 'parameters'));
    let position = -1;
    let index = 0;
    for (const parameter of parameters) {
      if (parameter.type !== 'parameter_declaration') return;
      for (const bound of fields(parameter, 'name')) {
        if (bound.text === name && parameter.equals(decl)) position = index;
        index++;
      }
    }
    const fnName = field(fn, 'name')?.text;
    const owner = this.packages.files.find(file => file.tree === fn.tree);
    if (position < 0 || !fnName || !owner) return;
    const found: { file: GoFile; node: Node }[] = [];
    let used = false;
    for (const file of this.packages.files) {
      const alias = file.pkg === owner.pkg ? undefined : [...file.imports].find(([, path]) => path === owner.pkg)?.[0];
      if (file.pkg !== owner.pkg && !alias) continue;
      walk(file.tree.rootNode, node => {
        const reference = file.pkg === owner.pkg ? node.type === 'identifier' && node.text === fnName :
          node.type === 'selector_expression' && unwrap(field(node, 'operand'))?.text === alias && field(node, 'field')?.text === fnName;
        if (!reference || node.parent?.type === 'function_declaration') return;
        const call = node.parent;
        if (call?.type === 'call_expression' && field(call, 'function')?.equals(node)) found.push({ file, node: call });
        else used = true;
      });
    }
    if (used || found.length !== 1) return;
    const args = children(field(found[0].node, 'arguments'));
    if (args.length !== index || args.some(arg => arg.type === 'variadic_argument')) return;
    return { file: found[0].file, node: args[position] };
  }

  // The default of the flag a `&path` argument binds: `StringVar(&p, name, default, usage)`, `StringVarP(&p, name, short, default, usage)`.
  private flagDefault(address: Node) {
    const list = address.parent;
    const call = list?.parent;
    if (list?.type !== 'argument_list' || call?.type !== 'call_expression') return;
    const callee = unwrap(field(call, 'function'));
    const method = callee?.type === 'selector_expression' ? field(callee, 'field')?.text : undefined;
    const args = children(list);
    if (!args[0]?.equals(address)) return;
    if (method === 'StringVar' && args.length === 4) return args[2];
    if (method === 'StringVarP' && args.length === 5) return args[3];
  }

  // `path := flag.String("config", "configs/app.yaml", usage)` (or StringP): the default `*path` has without the flag.
  private flagPointer(pointer: Node, file: GoFile): { node: Node; file: GoFile } | undefined {
    let value: Node | undefined;
    let at = file;
    if (pointer.type === 'identifier') {
      const decl = this.local(pointer.text, pointer);
      if (decl === 'ambiguous') return;
      if (decl) {
        const fn = this.enclosing(pointer).find(candidate => this.within(decl, candidate));
        if (!fn || this.reassigned(fn, pointer.text)) return;
        value = this.declValue(decl, pointer.text);
      }
    }
    if (!value) {
      const global = this.globalOf(pointer, file);
      if (!global || this.writes.some(write => this.writtenNames(write).some(name => this.globalOf(name, write.file) === global))) return;
      const binding = this.packages.globals.get(global)!;
      value = binding.value;
      at = binding.file;
    }
    const call = unwrap(value);
    const callee = call?.type === 'call_expression' ? unwrap(field(call, 'function')) : undefined;
    const method = callee?.type === 'selector_expression' ? field(callee, 'field')?.text : undefined;
    const args = children(field(call!, 'arguments'));
    if (method === 'String' && args.length === 3) return { node: args[1], file: at };
    if (method === 'StringP' && args.length === 4) return { node: args[2], file: at };
  }

  // Names assigned by an assignment or increment: `x = ...`, `*x = ...`, `x.f = ...` (the root of the left side).
  private writtenNames(write: { node: Node }) {
    const left = write.node.type === 'assignment_statement' ? children(field(write.node, 'left')) : children(write.node).slice(0, 1);
    return left.map(node => {
      let current = unwrap(node);
      while (current?.type === 'unary_expression' && field(current, 'operator')?.text === '*') current = unwrap(field(current, 'operand'));
      return current;
    }).filter((node): node is Node => !!node && (node.type === 'identifier' || node.type === 'selector_expression'));
  }

  // Whether code anywhere assigns or takes the address of a field on the gate's path.
  private fieldWritten(path: string[]) {
    const names = new Set(path);
    const hits = (node: Node | undefined): boolean => {
      let current = unwrap(node);
      while (current?.type === 'unary_expression' && field(current, 'operator')?.text === '*') current = unwrap(field(current, 'operand'));
      if (current?.type === 'index_expression') return hits(field(current, 'operand'));
      return current?.type === 'selector_expression' && (names.has(field(current, 'field')?.text ?? '') || hits(field(current, 'operand')));
    };
    for (const write of this.writes) {
      const left = write.node.type === 'assignment_statement' ? children(field(write.node, 'left')) : children(write.node).slice(0, 1);
      if (left.some(hits)) return true;
    }
    return this.addresses.some(({ node }) => hits(addressOf(node)));
  }

  // A loaded global the gate reads: nothing assigns it (besides a mapping assignment), and its address only reaches
  // load sites and mapping literals. An unknown decoder given its address could fill it from anywhere.
  private globalSafe(global: string, binding: Binding) {
    for (const write of this.writes) {
      if (this.allowedWrites.has(nodeKey(write.file, write.node))) continue;
      if (this.writtenNames(write).some(name => this.globalOf(name, write.file) === global)) return false;
    }
    for (const { file, node } of this.addresses) {
      const operand = addressOf(node);
      if (operand && this.globalOf(operand, file) === global && !this.allowed.has(nodeKey(file, node))) return false;
    }
    // A pointer global handed to code outside the module (a decoder) may be filled there.
    if (binding.node.type === 'var_spec' && this.pointerTyped(binding)) {
      for (const { file, node } of this.calls) {
        const callee = unwrap(field(node, 'function'));
        const pkg = callee?.type === 'selector_expression' ? unwrap(field(callee, 'operand')) : undefined;
        const path = pkg?.type === 'identifier' ? file.imports.get(pkg.text) : undefined;
        if (!path || path === this.packages.module || path.startsWith(this.packages.module + '/')) continue;
        for (const arg of children(field(node, 'arguments'))) {
          const value = unwrap(arg);
          if (value && this.globalOf(value, file) === global && !this.allowed.has(nodeKey(file, arg))) return false;
        }
      }
    }
    return true;
  }

  // A viper instance that reads no configuration source: no ReadInConfig and nothing that merges other sources.
  private viperUnread(viper: string) {
    this.scan();
    const calls = this.viperCalls.get(viper) ?? [];
    return !calls.some(call => viperOpaque.has(call.method) || call.method === 'ReadInConfig' || call.method === 'WatchConfig');
  }

  // The value an expression has at the default configuration: environment variables unset, flags at their defaults,
  // viper keys without a configuration file at their SetDefault values, and struct fields at the value every literal,
  // assignment and flag binding in the source gives them. `env` holds when any of those was read.
  private defaultValue(node: Node | undefined, file: GoFile, depth: number): Default | undefined {
    node = unwrap(node);
    if (!node || depth > 8) return;
    this.scan();
    const both = (a: Default | undefined, b: Default | undefined, value: Default['value']) =>
      a && b ? { value, env: a.env || b.env, from: sources(a, b) } : undefined;
    switch (node.type) {
      case 'true': case 'false':
        return this.local(node.text, node) ? undefined : { value: node.type === 'true', env: false };
      case 'interpreted_string_literal': case 'raw_string_literal': {
        const value = goString(node.text);
        return value === undefined ? undefined : { value, env: false };
      }
      case 'int_literal':
        return /^\d+$/.test(node.text) ? { value: Number(node.text), env: false } : undefined;
      case 'unary_expression': {
        const operator = field(node, 'operator')?.text;
        const operand = unwrap(field(node, 'operand'));
        if (operator === '!') {
          const inner = this.defaultValue(operand, file, depth + 1);
          return inner && typeof inner.value === 'boolean' ? { ...inner, value: !inner.value } : undefined;
        }
        if (operator === '*' && (operand?.type === 'identifier' || operand?.type === 'selector_expression')) {
          const flag = this.flagValue(operand, file);
          const inner = flag && this.defaultValue(flag.node, flag.file, depth + 1);
          return inner && { value: inner.value, env: true };
        }
        return;
      }
      case 'binary_expression': {
        const operator = field(node, 'operator')?.text;
        const left = this.defaultValue(field(node, 'left'), file, depth + 1);
        if (operator === '&&' || operator === '||') {
          if (left && typeof left.value === 'boolean' && left.value === (operator === '||')) return left;
          const right = this.defaultValue(field(node, 'right'), file, depth + 1);
          if (!left || !right || typeof left.value !== 'boolean' || typeof right.value !== 'boolean') return;
          return { value: right.value, env: left.env || right.env, from: sources(left, right) };
        }
        const right = this.defaultValue(field(node, 'right'), file, depth + 1);
        if (!left || !right || typeof left.value !== typeof right.value) return;
        if (operator === '==') return both(left, right, left.value === right.value);
        if (operator === '!=') return both(left, right, left.value !== right.value);
        return;
      }
      case 'call_expression': return this.defaultCall(node, file, depth);
      case 'identifier': case 'selector_expression': {
        if (node.type === 'identifier') {
          const decl = this.local(node.text, node);
          if (decl === 'ambiguous') return;
          if (decl) {
            const fn = this.enclosing(node).find(candidate => this.within(decl, candidate));
            if (!fn || this.reassigned(fn, node.text) || decl.type !== 'short_var_declaration' && decl.type !== 'var_spec') return;
            if (this.addresses.some(({ node: address }) => this.within(address, fn) && addressOf(address)?.text === node!.text)) return;
            const value = this.declValue(decl, node.text);
            if (!value || unwrap(value)?.type === 'call_expression' && this.resultIndex(decl, node.text) > 0) return;
            return this.defaultValue(value, file, depth + 1);
          }
        }
        const global = this.globalOf(node, file, true);
        if (global) {
          const binding = this.packages.globals.get(global)!;
          if (binding.node.type === 'const_spec') return this.defaultValue(binding.value, binding.file, depth + 1);
          if (this.writes.some(write => this.writtenNames(write).some(name => this.globalOf(name, write.file) === global))) return;
          const bindings = this.addresses.filter(({ file: at, node: address }) => this.globalOf(addressOf(address)!, at) === global);
          if (!bindings.length) return binding.value ? this.defaultValue(binding.value, binding.file, depth + 1) : undefined;
          if (bindings.length !== 1 || binding.value) return;
          const flag = this.flagBinding(bindings[0].node);
          const inner = flag && this.defaultValue(flag, bindings[0].file, depth + 1);
          return inner && { value: inner.value, env: true };
        }
        return node.type === 'selector_expression' ? this.fieldDefault(node, file, depth) : undefined;
      }
    }
  }

  private defaultCall(node: Node, file: GoFile, depth: number): Default | undefined {
    const callee = unwrap(field(node, 'function'));
    const args = children(field(node, 'arguments'));
    if (callee?.type !== 'selector_expression' && callee?.type !== 'identifier') return;
    const name = callee.type === 'selector_expression' ? field(callee, 'field')?.text ?? '' : callee.text;
    const operand = callee.type === 'selector_expression' ? unwrap(field(callee, 'operand')) : undefined;
    const pkg = operand?.type === 'identifier' && !this.local(operand.text, operand) ? file.imports.get(operand.text) : undefined;
    if (pkg === 'os' && name === 'Getenv' && args.length === 1) {
      const key = this.text(args[0], file, 0);
      return key === undefined ? undefined : this.envValue(key);
    }
    if (pkg === 'strings' && ['ToLower', 'ToUpper', 'TrimSpace'].includes(name) && args.length === 1) {
      const inner = this.defaultValue(args[0], file, depth + 1);
      if (typeof inner?.value !== 'string') return;
      return { ...inner, value: name === 'ToLower' ? inner.value.toLowerCase() : name === 'ToUpper' ? inner.value.toUpperCase() : inner.value.trim() };
    }
    const viper = operand && this.viperInstance(operand, file);
    if (viper && /^Get(?:Bool|String)$/.test(name) && args.length === 1) {
      const key = this.text(args[0], file, 0);
      if (!key || !this.viperUnread(viper)) return;
      const fallback = this.viperKeys({ style: 'viper', file, viper }, key.split('.'));
      if (fallback === 'unknown') return;
      // A variable viper reads for the key (AutomaticEnv, BindEnv) set at the default configuration.
      const bound = this.viperEnv(viper, key);
      if (!bound) return;
      if (bound.value !== '') {
        if (name === 'GetString') return bound;
        const parsed = /^(?:1|t|T|TRUE|true|True)$/.test(String(bound.value)) ? true : /^(?:0|f|F|FALSE|false|False)$/.test(String(bound.value)) ? false : undefined;
        return parsed === undefined ? undefined : { ...bound, value: parsed };
      }
      if (name === 'GetBool') return { value: fallback ?? false, env: true };
      // A string default: only a literal SetDefault, or none at all.
      const defaults = (this.viperCalls.get(viper) ?? []).filter(call => call.method === 'SetDefault' &&
        this.text(call.args[0], call.file, 0)?.toLowerCase() === key.toLowerCase());
      if (defaults.length > 1) return;
      const value = defaults.length ? this.text(defaults[0].args[1], defaults[0].file, 0) : '';
      return value === undefined ? undefined : { value, env: true };
    }
    // A module function or method whose body is a single return statement, followed one level at a time.
    if (args.length || depth > 4) return;
    let def: { file: GoFile; node: Node } | undefined;
    if (callee.type === 'identifier' && !this.local(callee.text, callee)) def = this.packages.functions.get(`${file.pkg}#${callee.text}`);
    else if (pkg) def = this.packages.functions.get(`${pkg}#${name}`);
    else if (operand) {
      const type = this.expressionType(operand, file);
      def = type ? this.packages.functions.get(`${type}.${name}`) : undefined;
    }
    let body = def && children(field(def.node, 'body'));
    if (body?.length === 1 && body[0].type === 'statement_list') body = children(body[0]);
    if (!def || body?.length !== 1 || body[0].type !== 'return_statement') return;
    const values = children(children(body[0])[0]);
    const returned = children(body[0])[0]?.type === 'expression_list' ? values : children(body[0]);
    if (returned.length !== 1) return;
    return this.defaultValue(returned[0], def.file, depth + 1);
  }

  // An environment variable at the default configuration: set by the default start command or an env file a dotenv
  // loader reads (see StartEnvironment), else unset (''). Undefined when another run target sets it, or code sets it.
  private startEnv?: StartEnvironment;
  private envValue(key: string): Default | undefined {
    const written = this.calls.some(({ file, node }) => {
      const callee = unwrap(field(node, 'function'));
      const pkg = callee?.type === 'selector_expression' ? unwrap(field(callee, 'operand')) : undefined;
      if (pkg?.type !== 'identifier' || file.imports.get(pkg.text) !== 'os' || field(callee!, 'field')?.text !== 'Setenv') return false;
      const name = this.text(children(field(node, 'arguments'))[0], file, 0);
      return name === undefined || name === key;
    });
    if (written) return;
    this.startEnv ??= new StartEnvironment(this.packages.root);
    const found = this.startEnv.lookup(key, this.dotenvFiles());
    if (found.kind === 'unknown') return;
    if (found.kind === 'unset') return { value: '', env: true };
    return { value: found.value, env: true, from: `${key}=${found.value} from ${found.source}` };
  }

  // Env files a dotenv loader reads into the environment: godotenv.Load() (.env) or Load("a", "b") with literal paths,
  // the godotenv autoload import. Null for any other loader or form.
  private dotenvLoads?: (string | null)[];
  private dotenvFiles() {
    if (this.dotenvLoads) return this.dotenvLoads;
    this.scan();
    const files: (string | null)[] = [];
    for (const file of this.packages.files) {
      for (const path of file.imports.values()) {
        if (path === 'github.com/joho/godotenv/autoload') files.push('.env');
        else if (path !== 'github.com/joho/godotenv' && /(?:^|\/)(?:godotenv|gotenv|dotenv|envfile)(?:\/|$)/i.test(path)) files.push(null);
      }
    }
    for (const { file, node } of this.calls) {
      const callee = unwrap(field(node, 'function'));
      const pkg = callee?.type === 'selector_expression' ? unwrap(field(callee, 'operand')) : undefined;
      if (pkg?.type !== 'identifier' || file.imports.get(pkg.text) !== 'github.com/joho/godotenv') continue;
      const method = field(callee!, 'field')?.text;
      if (method !== 'Load' && method !== 'Overload') continue;
      const args = children(field(node, 'arguments'));
      if (method === 'Overload') files.push(null);
      else if (!args.length) files.push('.env');
      else for (const arg of args) files.push(this.text(arg, file, 0) ?? null);
    }
    this.dotenvLoads = files;
    return files;
  }

  // The environment variable viper reads for a key: BindEnv(key, name), or AutomaticEnv with SetEnvPrefix. Its value
  // ('' when unset or not read); undefined when it cannot be named.
  private viperEnv(viper: string, key: string): Default | undefined {
    const calls = this.viperCalls.get(viper) ?? [];
    const binds = calls.filter(call => call.method === 'BindEnv' && this.text(call.args[0], call.file, 0)?.toLowerCase() === key.toLowerCase());
    const names: string[] = [];
    const prefixes = calls.filter(call => call.method === 'SetEnvPrefix').map(call => this.text(call.args[0], call.file, 0));
    if (prefixes.length > 1 || prefixes.some(prefix => prefix === undefined)) return;
    const automatic = calls.some(call => call.method === 'AutomaticEnv');
    const plain = (prefixes[0] ? prefixes[0].toUpperCase() + '_' : '') + key.toUpperCase();
    for (const bind of binds) {
      if (bind.args.length === 1) names.push(plain);
      for (const arg of bind.args.slice(1)) {
        const name = this.text(arg, bind.file, 0);
        if (name === undefined) return;
        names.push(name);
      }
    }
    if (automatic) {
      if (/[.-]/.test(key) && calls.some(call => call.method === 'SetEnvKeyReplacer')) return;
      names.push(plain);
    }
    for (const name of names) {
      const found = this.envValue(name);
      if (!found || found.value !== '') return found;
    }
    return { value: '', env: true };
  }

  // The struct type of a local, parameter, global or field selector.
  private expressionType(node: Node, file: GoFile): string | undefined {
    node = unwrap(node)!;
    if (node.type === 'identifier') {
      const decl = this.local(node.text, node);
      if (decl === 'ambiguous') return;
      if (decl) return this.declType(file, decl, node.text);
      const global = this.globalOf(node, file);
      return global ? this.bindingType(this.packages.globals.get(global)!) : undefined;
    }
    if (node.type !== 'selector_expression') return;
    const global = this.globalOf(node, file);
    if (global) return this.bindingType(this.packages.globals.get(global)!);
    const base = this.expressionType(field(node, 'operand')!, file);
    return base && this.structField(base, field(node, 'field')?.text ?? '')?.named;
  }

  // A field of a struct type: its type node and the named struct type it holds.
  private structField(type: string, name: string) {
    const declaration = this.packages.typeNodes.get(this.packages.resolveType(type));
    if (declaration?.node.type !== 'struct_type') return;
    const matches = children(children(declaration.node)[0]).filter(member =>
      member.type === 'field_declaration' && fields(member, 'name').some(node => node.text === name));
    if (matches.length !== 1) return;
    const typeNode = field(matches[0], 'type');
    const named = typeNode && (typeNode.type === 'type_identifier' || typeNode.type === 'qualified_type' || typeNode.type === 'pointer_type') ?
      this.typeKey(declaration.file, typeNode) : undefined;
    return { typeNode, file: declaration.file, named, tag: field(matches[0], 'tag')?.text ?? '' };
  }

  // A bool or string field of a module struct type that nothing decodes into: every composite literal of the type, every
  // assignment to a field of that name and every flag bound to it must agree on one value.
  private readonly reading = new Set<string>();
  private fieldDefault(node: Node, file: GoFile, depth: number): Default | undefined {
    const name = field(node, 'field')?.text ?? '';
    const type = this.expressionType(field(node, 'operand')!, file);
    const key = `${type}.${name}`;
    if (!type || this.reading.has(key)) return;
    this.reading.add(key);
    try {
      return this.fieldValues(type, name, depth);
    } finally {
      this.reading.delete(key);
    }
  }

  private fieldValues(type: string, name: string, depth: number): Default | undefined {
    const member = this.structField(type, name);
    if (!member || member.typeNode?.type !== 'type_identifier' || !['bool', 'string'].includes(member.typeNode.text) ||
      this.packages.typeNodes.has(`${member.file.pkg}#${member.typeNode.text}`)) return;
    // A decoder may fill the type (a load site, or a decode whose target is unknown); a default tag is applied by a loader.
    if (this.instances.has('unknown') || this.instances.has(`type:${type}`) || /\bdefault:/.test(member.tag)) return;
    const zero: Default['value'] = member.typeNode.text === 'bool' ? false : '';
    const values: Default[] = [];
    for (const { file: at, node: literal } of this.literals) {
      if (this.typeKey(at, field(literal, 'type')) !== type) continue;
      const elements = children(field(literal, 'body'));
      if (elements.some(element => element.type !== 'keyed_element')) return;
      const keyed = elements.find(element => (children(element).map(child => children(child)[0] ?? child)[0])?.text === name);
      // A value whose field is set again before anything reads it (`cfg := Default(); cfg.X = ...`): the assignment
      // below gives the field its value.
      if (this.overridden(literal, name)) continue;
      if (!keyed) {
        values.push({ value: zero, env: false });
        continue;
      }
      const last = children(keyed).at(-1);
      const value = this.defaultValue(last?.type === 'literal_element' ? children(last)[0] : last, at, depth + 1);
      if (!value) return;
      values.push(value);
    }
    for (const write of this.writes) {
      const left = write.node.type === 'assignment_statement' ? children(field(write.node, 'left')) : children(write.node).slice(0, 1);
      const index = left.findIndex(target => unwrap(target)?.type === 'selector_expression' && field(unwrap(target)!, 'field')?.text === name);
      if (index < 0) continue;
      if (this.skipped(write.node, write.file, depth)) continue;
      const right = children(field(write.node, 'right'));
      if (write.node.type !== 'assignment_statement' || field(write.node, 'operator')?.text !== '=' || right.length !== left.length) return;
      const value = this.defaultValue(right[index], write.file, depth + 1);
      if (!value) return;
      values.push(value);
    }
    for (const { file: at, node: address } of this.addresses) {
      const operand = addressOf(address);
      if (operand?.type === 'selector_expression' && field(operand, 'field')?.text === name) {
        const flag = this.flagBinding(address);
        const value = flag && this.defaultValue(flag, at, depth + 1);
        if (!value) return;
        values.push({ value: value.value, env: true });
      } else if (operand && this.decodedInto(address, at, type)) return;
    }
    if (!values.length || values.some(entry => entry.value !== values[0].value)) return;
    return { value: values[0].value, env: true };
  }

  // Whether every value a composite literal builds has the field assigned again before it is used: the literal (or its
  // address) is held by a local `v := ...`, or returned by a function whose every call is held by such a local or
  // returned in turn, and the function holding it assigns `v.name = ...` as a later top-level statement with no return
  // in between.
  private overridden(literal: Node, name: string, depth = 0): boolean {
    if (depth > 3) return false;
    let node = literal;
    while (node.parent?.type === 'parenthesized_expression' ||
      node.parent?.type === 'unary_expression' && field(node.parent, 'operator')?.text === '&' && node === literal) node = node.parent;
    const list = node.parent;
    if (list?.type !== 'expression_list') return false;
    const holder = list.parent;
    if (holder?.type === 'short_var_declaration' && field(holder, 'right')?.equals(list)) {
      const names = children(field(holder, 'left'));
      const values = children(list);
      const index = values.findIndex(value => value.equals(node));
      if (values.length !== names.length || index < 0 || names[index].type !== 'identifier') return false;
      return this.assignedAfter(holder, names[index].text, name);
    }
    if (holder?.type !== 'return_statement' || children(list).length !== 1) return false;
    const fn = this.enclosing(holder)[0];
    if (fn?.type !== 'function_declaration' && fn?.type !== 'method_declaration') return false;
    const fnName = field(fn, 'name')?.text;
    if (!fnName) return false;
    const callers = this.calls.filter(({ file, node: call }) => {
      const callee = unwrap(field(call, 'function'));
      let def: { node: Node } | undefined;
      if (callee?.type === 'identifier' && callee.text === fnName && !this.local(callee.text, callee)) def = this.packages.functions.get(`${file.pkg}#${fnName}`);
      else if (callee?.type === 'selector_expression' && field(callee, 'field')?.text === fnName) {
        const operand = unwrap(field(callee, 'operand'));
        const pkg = operand?.type === 'identifier' && !this.local(operand.text, operand) ? file.imports.get(operand.text) : undefined;
        if (pkg) def = this.packages.functions.get(`${pkg}#${fnName}`);
        else if (fn.type === 'method_declaration') return true;
      }
      return !!def && def.node.equals(fn);
    });
    // A function used as a value (not called) may hand its result anywhere.
    const references = this.valueUses.get(fnName) ?? this.packages.files.some(file => {
      let found = false;
      walk(file.tree.rootNode, current => {
        if (found || current.type !== 'identifier' && current.type !== 'field_identifier' || current.text !== fnName) return;
        const parent = current.parent;
        const called = parent?.type === 'call_expression' && field(parent, 'function')?.equals(current) ||
          parent?.type === 'selector_expression' && parent.parent?.type === 'call_expression' && field(parent.parent, 'function')?.equals(parent);
        if (!called && !(parent && field(parent, 'name')?.equals(current))) found = true;
      });
      return found;
    });
    this.valueUses.set(fnName, references);
    return callers.length > 0 && !references && callers.every(({ node: call }) => this.overridden(call, name, depth + 1));
  }

  private readonly valueUses = new Map<string, boolean>();

  private assignedAfter(decl: Node, variable: string, name: string) {
    const block = decl.parent;
    if (block?.type !== 'statement_list') return false;
    for (const statement of children(block).filter(statement => statement.startIndex > decl.startIndex)) {
      if (statement.type === 'assignment_statement' && field(statement, 'operator')?.text === '=' &&
          children(field(statement, 'left')).some(target => {
            const selector = unwrap(target);
            const operand = selector?.type === 'selector_expression' ? unwrap(field(selector, 'operand')) : undefined;
            return field(selector!, 'field')?.text === name && operand?.type === 'identifier' && operand.text === variable;
          })) return true;
      let returns = false;
      walk(statement, current => { if (current.type === 'return_statement' || current.type === 'go_statement' || current.type === 'defer_statement') returns = true; });
      if (returns) return false;
    }
    return false;
  }

  // Whether an address of a value that may be of a type is handed to a call outside the module (a decoder or flag set).
  private decodedInto(address: Node, file: GoFile, type: string) {
    const list = address.parent;
    const call = list?.parent;
    if (list?.type !== 'argument_list' || call?.type !== 'call_expression') return false;
    const callee = unwrap(field(call, 'function'));
    const pkg = callee?.type === 'selector_expression' ? unwrap(field(callee, 'operand')) : undefined;
    const path = pkg?.type === 'identifier' && !this.local(pkg.text, pkg) ? file.imports.get(pkg.text) : undefined;
    if (path === undefined || path === this.packages.module || path.startsWith(this.packages.module + '/')) return false;
    const operand = addressOf(address)!;
    if (operand.type === 'composite_literal') return this.typeKey(file, field(operand, 'type')) === type;
    const found = this.expressionType(operand, file);
    return found === undefined || found === type;
  }

  // Whether a statement sits in a branch that does not run at the default configuration.
  private skipped(node: Node, file: GoFile, depth: number) {
    for (let current: Node | null = node; current?.parent; current = current.parent) {
      const parent: Node = current.parent;
      if (functions.has(parent.type)) return false;
      if (parent.type !== 'if_statement' || field(parent, 'condition')?.equals(current) || field(parent, 'initializer')) continue;
      const condition = this.defaultValue(field(parent, 'condition'), file, depth + 1);
      if (typeof condition?.value !== 'boolean') continue;
      const inConsequence = field(parent, 'consequence')?.equals(current);
      if (inConsequence ? !condition.value : field(parent, 'alternative')?.equals(current) && condition.value) return true;
    }
    return false;
  }

  // The default of the flag an address argument binds: `BoolVar(&v, name, default, usage)` and the P, String forms.
  private flagBinding(address: Node) {
    const list = address.parent;
    const call = list?.parent;
    if (list?.type !== 'argument_list' || call?.type !== 'call_expression') return;
    const callee = unwrap(field(call, 'function'));
    const method = callee?.type === 'selector_expression' ? field(callee, 'field')?.text : undefined;
    const args = children(list);
    if (!args[0]?.equals(address)) return;
    if ((method === 'BoolVar' || method === 'StringVar') && args.length === 4) return args[2];
    if ((method === 'BoolVarP' || method === 'StringVarP') && args.length === 5) return args[3];
  }

  // `debug := flag.Bool("debug", false, usage)` (or BoolP, String, StringP): the default `*debug` has without the flag.
  private flagValue(pointer: Node, file: GoFile): { node: Node; file: GoFile } | undefined {
    let value: Node | undefined;
    let at = file;
    if (pointer.type === 'identifier') {
      const decl = this.local(pointer.text, pointer);
      if (decl === 'ambiguous') return;
      if (decl) {
        const fn = this.enclosing(pointer).find(candidate => this.within(decl, candidate));
        if (!fn || this.reassigned(fn, pointer.text)) return;
        value = this.declValue(decl, pointer.text);
      }
    }
    if (!value) {
      const global = this.globalOf(pointer, file);
      if (!global || this.writes.some(write => this.writtenNames(write).some(name => this.globalOf(name, write.file) === global))) return;
      const binding = this.packages.globals.get(global)!;
      value = binding.value;
      at = binding.file;
    }
    const call = unwrap(value);
    const callee = call?.type === 'call_expression' ? unwrap(field(call, 'function')) : undefined;
    const pkg = callee?.type === 'selector_expression' ? unwrap(field(callee, 'operand')) : undefined;
    const path = pkg?.type === 'identifier' ? at.imports.get(pkg.text) : undefined;
    if (path !== 'flag' && path !== 'github.com/spf13/pflag') return;
    const method = field(callee!, 'field')?.text;
    const args = children(field(call!, 'arguments'));
    if ((method === 'String' || method === 'Bool') && args.length === 3) return { node: args[1], file: at };
    if ((method === 'StringP' || method === 'BoolP') && args.length === 4) return { node: args[2], file: at };
  }

  private pointerTyped(binding: Binding) {
    const type = field(binding.node, 'type');
    if (type) return this.packages.isPointer(binding.file, type);
    const value = unwrap(binding.value);
    return !!addressOf(value) || value?.type === 'call_expression' && unwrap(field(value, 'function'))?.text === 'new';
  }

  // Values of a loaded type made outside its loader: the gate could read one of those instead.
  private constructed(type: string, site: LoadSite) {
    const outside = (file: GoFile, node: Node) => !(site.fn && file.path === site.file.path && this.within(node, site.fn)) &&
      !this.loadedGlobalSpec(file, node);
    for (const { file, node } of this.literals) {
      if (this.typeKey(file, field(node, 'type')) === type && outside(file, node)) return true;
    }
    for (const { file, node } of this.calls) {
      const callee = unwrap(field(node, 'function'));
      if (callee?.type !== 'identifier' || callee.text !== 'new') continue;
      const arg = children(field(node, 'arguments'))[0];
      if (this.typeKey(file, arg) === type && outside(file, node)) return true;
    }
    for (const { file, node } of this.variables) {
      const typeNode = field(node, 'type');
      if (typeNode && typeNode.type !== 'pointer_type' && this.typeKey(file, typeNode) === type && outside(file, node)) return true;
    }
    return false;
  }

  // Whether a node lies in the declaration of a global that a load site fills.
  private loadedGlobalSpec(file: GoFile, node: Node) {
    if (this.enclosing(node).length) return false;
    for (let current: Node | null = node; current; current = current.parent) {
      if (current.type === 'var_spec') return fields(current, 'name').some(name => this.instances.has(`var:${file.pkg}#${name.text}`));
    }
    return false;
  }

  private bindingType(binding: Binding) {
    const type = field(binding.node, 'type');
    if (type) return this.typeKey(binding.file, type);
    const value = unwrap(binding.value);
    return value ? this.valueType(binding.file, value, 0) : undefined;
  }

  private declType(file: GoFile, decl: Node, name: string) {
    if (decl.type === 'parameter_declaration' || decl.type === 'variadic_parameter_declaration') {
      return decl.type === 'parameter_declaration' ? this.typeKey(file, field(decl, 'type')) : undefined;
    }
    if (decl.type === 'var_spec' && field(decl, 'type')) return this.typeKey(file, field(decl, 'type'));
    if (decl.type !== 'var_spec' && decl.type !== 'short_var_declaration') return;
    const value = this.declValue(decl, name);
    const index = this.resultIndex(decl, name);
    return value ? this.valueType(file, unwrap(value)!, index) : undefined;
  }

  // The struct type of `T{}`, `&T{}`, `new(T)`, or the declared result of a module function call.
  private valueType(file: GoFile, value: Node, index: number): string | undefined {
    const inner = addressOf(value) ?? value;
    if (inner.type === 'composite_literal') return this.typeKey(file, field(inner, 'type'));
    if (inner.type !== 'call_expression') return;
    const callee = unwrap(field(inner, 'function'));
    if (callee?.type === 'identifier' && callee.text === 'new') return this.typeKey(file, children(field(inner, 'arguments'))[0]);
    let key: string | undefined;
    if (callee?.type === 'identifier') key = `${file.pkg}#${callee.text}`;
    else if (callee?.type === 'selector_expression') {
      const pkg = unwrap(field(callee, 'operand'));
      const path = pkg?.type === 'identifier' ? file.imports.get(pkg.text) : undefined;
      if (path) key = `${path}#${field(callee, 'field')?.text}`;
    }
    const def = key ? this.packages.functions.get(key) : undefined;
    if (!def) return;
    const result = field(def.node, 'result');
    if (!result) return;
    const types = result.type === 'parameter_list' ?
      children(result).flatMap(parameter => {
        const names = fields(parameter, 'name').length || 1;
        return Array.from({ length: names }, () => field(parameter, 'type'));
      }) : [result];
    return this.typeKey(def.file, types[index]);
  }

  // A named struct type key (pointers removed), for type, identifier and qualified forms.
  private typeKey(file: GoFile, node: Node | undefined): string | undefined {
    node = unwrap(node);
    while (node?.type === 'pointer_type' || node?.type === 'unary_expression' && field(node, 'operator')?.text === '*') {
      node = unwrap(node.type === 'pointer_type' ? children(node)[0] : field(node, 'operand'));
    }
    if (!node) return;
    let key: string | undefined;
    if (node.type === 'type_identifier' || node.type === 'identifier') key = `${file.pkg}#${node.text}`;
    else if (node.type === 'qualified_type') key = this.packages.typeKey(file, node);
    else if (node.type === 'selector_expression') {
      const pkg = unwrap(field(node, 'operand'));
      const path = pkg?.type === 'identifier' ? file.imports.get(pkg.text) : undefined;
      if (path) key = `${path}#${field(node, 'field')?.text}`;
    }
    if (!key) return;
    key = this.packages.resolveType(key);
    return this.packages.typeNodes.get(key)?.node.type === 'struct_type' ? key : undefined;
  }

  // A package-level variable (or, with constants, a constant) an identifier or `pkg.Name` refers to.
  private globalOf(node: Node, file: GoFile, constants = false): string | undefined {
    node = unwrap(node)!;
    let key: string | undefined;
    if (node.type === 'identifier') {
      if (this.local(node.text, node) || file.imports.has(node.text)) return;
      key = `${file.pkg}#${node.text}`;
    } else if (node.type === 'selector_expression') {
      const pkg = unwrap(field(node, 'operand'));
      if (pkg?.type !== 'identifier' || this.local(pkg.text, pkg)) return;
      const path = file.imports.get(pkg.text);
      if (!path) return;
      key = `${path}#${field(node, 'field')?.text}`;
    }
    const binding = key ? this.packages.globals.get(key) : undefined;
    if (!binding || this.packages.variant.has(key!)) return;
    if (binding.node.type !== 'var_spec' && !(constants && binding.node.type === 'const_spec')) return;
    return key;
  }

  private enclosing(node: Node) {
    const found: Node[] = [];
    for (let current = node.parent; current; current = current.parent) {
      if (functions.has(current.type)) found.push(current);
    }
    return found;
  }

  private within(node: Node, container: Node) {
    return node.tree === container.tree && node.startIndex >= container.startIndex && node.endIndex <= container.endIndex;
  }

  // The declaration of a local name, searching enclosing functions from the innermost. A name declared more than once
  // in one function is ambiguous.
  private local(name: string, node: Node): Node | 'ambiguous' | undefined {
    for (const fn of this.enclosing(node)) {
      const found = this.declarations(fn).get(name);
      if (found && found.length > 1) return 'ambiguous';
      if (found) return found[0];
    }
  }

  private readonly scopes = new Map<object, Map<string, Map<string, Node[]>>>();
  // Every name declared anywhere inside a function, with its declaring nodes.
  private declarations(fn: Node) {
    let byTree = this.scopes.get(fn.tree);
    if (!byTree) this.scopes.set(fn.tree, byTree = new Map());
    const key = `${fn.startIndex}:${fn.endIndex}`;
    let names = byTree.get(key);
    if (names) return names;
    names = new Map();
    byTree.set(key, names);
    walk(fn, current => {
      if (!declaring.has(current.type)) return;
      const bound = current.type === 'type_switch_statement' ? children(field(current, 'alias')) :
        [...fields(current, 'name'), ...children(field(current, 'left'))];
      for (const item of bound) {
        if (item.type !== 'identifier') continue;
        const list = names!.get(item.text) ?? [];
        list.push(current);
        names!.set(item.text, list);
      }
    });
    return names;
  }

  // Whether a function assigns a name after declaring it (`x = ...`, `*x = ...`) or redeclares it with `:=`.
  private reassigned(fn: Node, name: string) {
    let found = false;
    walk(fn, node => {
      if (found || node.type !== 'assignment_statement' && node.type !== 'inc_statement' && node.type !== 'dec_statement') return;
      if (this.writtenNames({ node }).some(target => target.type === 'identifier' && target.text === name)) found = true;
    });
    return found;
  }

  private resultIndex(decl: Node, name: string) {
    const names = decl.type === 'var_spec' ? fields(decl, 'name') : children(field(decl, 'left'));
    return Math.max(0, names.findIndex(node => node.text === name));
  }

  // The initializer of a declared local: the matching right-hand value, or the single call of a multi-value declaration.
  private declValue(decl: Node, name: string) {
    const names = decl.type === 'var_spec' ? fields(decl, 'name') : decl.type === 'short_var_declaration' ? children(field(decl, 'left')) : [];
    const values = decl.type === 'var_spec' ? children(field(decl, 'value')) : decl.type === 'short_var_declaration' ? children(field(decl, 'right')) : [];
    const index = names.findIndex(node => node.text === name);
    if (index < 0) return;
    if (values.length === names.length) return values[index];
    if (values.length === 1 && unwrap(values[0])?.type === 'call_expression') return values[0];
  }
}

// The import an identifier names. An unaliased gopkg.in/yaml.v3 or go-yaml import is named by its package (yaml),
// not by the last path element.
function importPath(file: GoFile, name: string) {
  const direct = file.imports.get(name);
  if (direct) return direct;
  for (const [alias, path] of file.imports) {
    const last = path.split('/').pop()!;
    if (alias === last && last.replace(/\.v\d+$/, '').replace(/^go-/, '') === name) return path;
  }
}

function fromJson(value: unknown): YNode {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { kind: 'map', entries: new Map(Object.entries(value).map(([key, item]) => [key, fromJson(item)])) };
  }
  if (typeof value === 'boolean') return { kind: 'scalar', text: String(value), quoted: false };
  if (typeof value === 'string') return { kind: 'scalar', text: value, quoted: true };
  if (value === null) return { kind: 'scalar', text: '', quoted: false };
  if (typeof value === 'number') return { kind: 'scalar', text: String(value), quoted: false };
  return { kind: 'opaque' };
}

// A conservative reader for block-style YAML mappings. Anything it cannot read exactly (anchors, aliases, tags, merge
// keys, several documents, tabs, unbalanced quotes) makes the whole file unreadable; sequences, flow collections,
// block scalars and multi-line plain scalars become opaque values.
export function parseYaml(source: string): YNode | undefined {
  const lines: { indent: number; text: string }[] = [];
  let started = false;
  for (const raw of source.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const content = stripComment(raw);
    if (content === undefined) return;
    if (!content.trim()) continue;
    const indent = /^ */.exec(content)![0].length;
    if (content[indent] === '\t') return;
    const text = content.trim();
    if (text === '---') {
      if (started) return;
      started = true;
      continue;
    }
    if (text.startsWith('%') || text === '...' || text.startsWith('--- ')) return;
    started = true;
    lines.push({ indent, text });
  }
  let index = 0;
  const dash = (text: string) => text === '-' || text.startsWith('- ');
  const skip = (indent: number, sequence: boolean) => {
    while (index < lines.length && (lines[index].indent > indent || sequence && lines[index].indent === indent && dash(lines[index].text))) index++;
  };
  const block = (indent: number): YNode | undefined => {
    const entries = new Map<string, YNode | 'dup'>();
    while (index < lines.length && lines[index].indent >= indent) {
      const line = lines[index];
      if (line.indent !== indent || dash(line.text)) return;
      const split = splitKey(line.text);
      if (!split || split[0] === '<<') return;
      const [key, rest] = split;
      index++;
      let value: YNode;
      const next = lines[index];
      if (!rest) {
        if (next && next.indent === indent && dash(next.text)) {
          skip(indent, true);
          value = { kind: 'opaque' };
        } else if (next && next.indent > indent) {
          if (dash(next.text)) {
            skip(indent, false);
            value = { kind: 'opaque' };
          } else {
            const child = block(next.indent);
            if (!child) return;
            value = child;
          }
        } else value = { kind: 'scalar', text: '', quoted: false };
      } else if (/^[&*!]/.test(rest)) {
        return;
      } else if (/^[|>\[{]/.test(rest) || next && next.indent > indent) {
        skip(indent, false);
        value = { kind: 'opaque' };
      } else {
        const quoted = /^["']/.test(rest);
        value = quoted && !/^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')$/.test(rest) ? { kind: 'opaque' } :
          { kind: 'scalar', text: rest, quoted };
      }
      entries.set(key, entries.has(key) ? 'dup' : value);
    }
    return { kind: 'map', entries };
  };
  if (!lines.length) return { kind: 'map', entries: new Map() };
  const document = block(lines[0].indent);
  return index === lines.length ? document : undefined;
}

// Removes a trailing comment, keeping `#` inside quoted scalars. Returns undefined for an unterminated quote.
function stripComment(line: string): string | undefined {
  let quote = '';
  let previous = '';
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote) {
      if (quote === '"' && char === '\\') index++;
      else if (char === quote) {
        if (quote === "'" && line[index + 1] === "'") index++;
        else quote = '';
      }
    } else if (char === '#' && (index === 0 || /\s/.test(line[index - 1]))) {
      return line.slice(0, index).replace(/\s+$/, '');
    } else if ((char === '"' || char === "'") && (previous === '' || /[:\-\[{,]/.test(previous))) {
      quote = char;
    }
    if (!/\s/.test(char)) previous = quote && char !== quote ? previous : char;
  }
  return quote ? undefined : line;
}

// `key: rest` with a plain or quoted key.
function splitKey(text: string): [string, string] | undefined {
  if (/^["']/.test(text)) {
    const match = /^(?:"([^"\\]*)"|'([^']*)')\s*:(?:\s+(.*))?$/.exec(text);
    return match ? [match[1] ?? match[2], (match[3] ?? '').trim()] : undefined;
  }
  if (/^[?\[{&*!|>@`%]/.test(text)) return;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === ':' && (index + 1 === text.length || text[index + 1] === ' ')) {
      return [text.slice(0, index).trim(), text.slice(index + 1).trim()];
    }
  }
}
