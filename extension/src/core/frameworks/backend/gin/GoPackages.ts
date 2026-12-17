import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, posix, relative } from 'node:path';
import type { Node, Parser, Tree } from 'web-tree-sitter';
import { children, field, fields, goString } from '../treesitter/GoSyntax';
import { GoModules, type DependencyPackage } from './GoModules';

export type GoFile = { path: string; pkg: string; packageName: string; imports: Map<string, string>; tree: Tree };
export type Declaration = { file: GoFile; node: Node };
export type Binding = Declaration & { value?: Node };
type GoType = { fields: Map<string, GoTypeField> };
type GoTypeField = { type: string; embedded: boolean };

export class GoPackages {
  readonly files: GoFile[] = [];
  readonly functions = new Map<string, Declaration>();
  readonly initializers: Declaration[] = [];
  readonly globals = new Map<string, Binding>();
  // Globals declared more than once or in a file with build constraints: their value depends on the build.
  readonly variant = new Set<string>();
  readonly types = new Map<string, GoType>();
  // Named types mentioned by each declared type, including slice, map, function and interface members.
  readonly typeRefs = new Map<string, string[]>();
  // The type expression of each declared type, such as `func(*gin.RouterGroup)` for `type Route func(*gin.RouterGroup)`.
  readonly typeNodes = new Map<string, Declaration>();
  private readonly byPackage = new Map<string, GoFile[]>();
  private readonly aliases = new Map<string, string>();
  private readonly pointerAliases = new Set<string>();
  readonly module: string;
  private parser?: Parser;
  private modules?: GoModules;
  // Packages of other modules parsed on demand (see dependency), by import path.
  private readonly dependencies = new Map<string, { files: GoFile[]; source: DependencyPackage } | undefined>();
  // Absolute paths of the dependency source files read.
  readonly dependencyInputs: string[] = [];

  constructor(readonly root: string, readonly manifest: string) {
    this.module = /^\s*module\s+(\S+)/m.exec(manifest)?.[1]?.replace(/^"|"$/g, '') ?? '';
  }

  // The non-test files of a package of a required module, parsed only when asked for and kept until close: those in a
  // build no default build includes and those marked ignore are left out. Undefined when its source is not on disk
  // (see GoModules) or holds no Go file. Their paths are the display paths of the source (see GoModules).
  dependency(importPath: string) {
    if (this.dependencies.has(importPath)) return this.dependencies.get(importPath);
    let found: { files: GoFile[]; source: DependencyPackage } | undefined;
    const source = this.parser && !this.sourcePackages(importPath).length ?
      (this.modules ??= new GoModules(this.root, this.manifest)).locate(importPath) : undefined;
    if (source) {
      const files: GoFile[] = [];
      let entries: string[] = [];
      try {
        entries = readdirSync(source.dir).filter(name => name.endsWith('.go') && !name.endsWith('_test.go') && !/^[._]/.test(name)).sort();
      } catch {
        // Unreadable: no source.
      }
      for (const name of entries.slice(0, 256)) {
        const absolute = join(source.dir, name);
        let text: string;
        try {
          if (!statSync(absolute).isFile() || statSync(absolute).size > 1024 * 1024) continue;
          text = readFileSync(absolute, 'utf8');
        } catch {
          continue;
        }
        const tree = this.parser!.parse(text);
        if (!tree) continue;
        const file: GoFile = { path: posix.join(source.display, name), pkg: importPath, imports: new Map(), tree,
          packageName: children(children(tree.rootNode).find(node => node.type === 'package_clause'))[0]?.text ?? '' };
        if (ignored(tree) || defaultBuild(file) === false || file.packageName.endsWith('_test')) {
          tree.delete();
          continue;
        }
        if (!this.dependencyInputs.includes(absolute)) this.dependencyInputs.push(absolute);
        for (const spec of children(tree.rootNode).filter(node => node.type === 'import_declaration')
          .flatMap(node => children(node)).flatMap(node => node.type === 'import_spec_list' ? children(node) : [node])) {
          const path = goString(field(spec, 'path')?.text ?? '');
          if (path) file.imports.set(field(spec, 'name')?.text ?? this.packageName(path) ?? importName(path), path);
        }
        files.push(file);
      }
      if (files.length) found = { files, source };
    }
    this.dependencies.set(importPath, found);
    return found;
  }

  // The name an unaliased import of a package binds, from its package clause (`example.com/go-kit` may be package kit):
  // an analyzed package, or one of a required module whose source is on disk, read without parsing. Undefined otherwise.
  private readonly packageNames = new Map<string, string | undefined>();
  private packageName(importPath: string) {
    const analyzed = this.sourcePackages(importPath).find(file => !file.packageName.endsWith('_test'));
    if (analyzed) return analyzed.packageName;
    if (this.packageNames.has(importPath)) return this.packageNames.get(importPath);
    const source = this.parser ? (this.modules ??= new GoModules(this.root, this.manifest)).locate(importPath) : undefined;
    let name: string | undefined;
    try {
      for (const entry of source ? readdirSync(source.dir).sort() : []) {
        if (!entry.endsWith('.go') || entry.endsWith('_test.go') || /^[._]/.test(entry)) continue;
        const absolute = join(source!.dir, entry);
        if (!statSync(absolute).isFile() || statSync(absolute).size > 1024 * 1024) continue;
        const text = readFileSync(absolute, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
        const header = /^\s*package\s+(\w+)/m.exec(text);
        if (!header || header[1].endsWith('_test') || /^\s*\/\/\s*(?:go:build\s+ignore|\+build\s+ignore)\s*$/m.test(text.slice(0, header.index))) continue;
        name = header[1];
        break;
      }
    } catch {
      name = undefined;
    }
    this.packageNames.set(importPath, name);
    return name;
  }

  // Whether a non-test Go file of a package of a required module contains a text, read without parsing (to skip
  // parsing packages that cannot matter). False when its source is not on disk.
  private readonly mentioned = new Map<string, boolean>();
  dependencyMentions(importPath: string, needle: string) {
    const key = `${importPath}\0${needle}`;
    if (this.mentioned.has(key)) return this.mentioned.get(key)!;
    const source = this.parser && !this.sourcePackages(importPath).length ?
      (this.modules ??= new GoModules(this.root, this.manifest)).locate(importPath) : undefined;
    let found = false;
    try {
      for (const name of source ? readdirSync(source.dir) : []) {
        if (!name.endsWith('.go') || name.endsWith('_test.go') || /^[._]/.test(name)) continue;
        const absolute = join(source!.dir, name);
        if (statSync(absolute).isFile() && statSync(absolute).size <= 1024 * 1024 && readFileSync(absolute, 'utf8').includes(needle)) {
          found = true;
          break;
        }
      }
    } catch {
      found = false;
    }
    this.mentioned.set(key, found);
    return found;
  }

  // Every package of the required module holding a package (see dependency), with the text of its non-test Go files, to
  // find which of them name something before parsing any: the module's directories, without testdata, vendor, hidden or
  // `_` directories and nested modules. Undefined when the module's source is not on disk or is larger than the limits
  // (then not every package is known). The files read are dependency inputs (see dependencyPaths).
  modulePackages(importPath: string): { path: string; text: string }[] | undefined {
    const source = this.parser && !this.sourcePackages(importPath).length ?
      (this.modules ??= new GoModules(this.root, this.manifest)).locate(importPath) : undefined;
    if (!source) return;
    const found: { path: string; text: string }[] = [];
    const read: string[] = [];
    let directories = 0, bytes = 0;
    const visit = (dir: string, sub: string): boolean => {
      if (++directories > 4096) return false;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      } catch {
        return false;
      }
      if (sub && entries.some(entry => entry.name === 'go.mod' && entry.isFile())) return true;
      const texts: string[] = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.go') || entry.name.endsWith('_test.go') || /^[._]/.test(entry.name)) continue;
        try {
          const text = readFileSync(join(dir, entry.name), 'utf8');
          read.push(join(dir, entry.name));
          bytes += text.length;
          texts.push(text);
        } catch {
          return false;
        }
        if (bytes > 64 * 1024 * 1024) return false;
      }
      if (texts.length) found.push({ path: sub ? `${source.module}/${sub}` : source.module, text: texts.join('\n') });
      for (const entry of entries) {
        if (!entry.isDirectory() || /^[._]/.test(entry.name) || entry.name === 'testdata' || entry.name === 'vendor') continue;
        if (!visit(join(dir, entry.name), sub ? `${sub}/${entry.name}` : entry.name)) return false;
      }
      return true;
    };
    if (!visit(source.root, '')) return;
    for (const file of read) if (!this.dependencyInputs.includes(file)) this.dependencyInputs.push(file);
    return found;
  }

  // The dependency source files read, relative to the root (installed inputs that decided the analysis).
  dependencyPaths() {
    return this.dependencyInputs.map(file => relative(this.root, file).split('\\').join('/')).sort();
  }

  read(parser: Parser, incomplete: (file: string, reason: string) => void) {
    this.parser = parser;
    const packageNames = new Map<string, string>();
    let bytesLeft = 32 * 1024 * 1024;
    let limited = false;
    const visit = (directory: string) => {
      if (directory && statSync(join(this.root, directory, 'go.mod'), { throwIfNoEntry: false })?.isFile()) return;
      for (const entry of readdirSync(join(this.root, directory), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (limited) break;
        if (/^[._]/.test(entry.name) || entry.name === 'vendor' || entry.name === 'node_modules' || entry.name === 'testdata') continue;
        const path = posix.join(directory, entry.name);
        if (entry.isDirectory()) visit(path);
        if (!entry.isFile() || !path.endsWith('.go') || path.endsWith('_test.go')) continue;
        const absolute = join(this.root, path);
        bytesLeft -= statSync(absolute).size;
        if (this.files.length >= 4096 || bytesLeft < 0) {
          incomplete(path, 'Go source analysis limit reached');
          limited = true;
          break;
        }
        const tree = parser.parse(readFileSync(absolute, 'utf8'));
        if (!tree) {
          incomplete(path, 'Go source could not be parsed');
          continue;
        }
        // A file built only with the ignore tag is a standalone program (`go run file.go`), never part of its directory's
        // package: keeping it would let its main or package name replace the real ones.
        if (ignored(tree)) {
          tree.delete();
          continue;
        }
        const packageName = children(children(tree.rootNode).find(node => node.type === 'package_clause'))[0]?.text ?? '';
        const pkg = directory ? `${this.module}/${directory}` : this.module;
        const file = { path, pkg, packageName, tree, imports: new Map() };
        this.files.push(file);
        const siblings = this.byPackage.get(pkg) ?? [];
        siblings.push(file);
        this.byPackage.set(pkg, siblings);
        packageNames.set(pkg, packageName);
      }
    };
    visit('');
    for (const file of this.files) {
      const declarations = children(file.tree.rootNode);
      for (const declaration of declarations.filter(node => node.type === 'import_declaration')) {
        const contents = children(declaration);
        const specs = contents.flatMap(node => node.type === 'import_spec_list' ? children(node) : [node]);
        for (const spec of specs) {
          const path = goString(field(spec, 'path')?.text ?? '');
          if (!path) continue;
          const name = field(spec, 'name')?.text ?? packageNames.get(path) ?? importName(path);
          file.imports.set(name, path);
        }
      }
      for (const node of declarations) this.index(file, node);
    }
  }

  typeKey(file: GoFile, node?: Node): string {
    if (!node) return '';
    if (node.type === 'pointer_type') return this.typeKey(file, children(node)[0]);
    if (node.type === 'qualified_type') {
      return `${file.imports.get(field(node, 'package')?.text ?? '') ?? ''}#${field(node, 'name')?.text ?? ''}`;
    }
    return node.type === 'type_identifier' ? `${file.pkg}#${node.text}` : '';
  }

  resolveType(key: string) {
    const seen = new Set<string>();
    while (this.aliases.has(key) && !seen.has(key)) {
      seen.add(key);
      key = this.aliases.get(key)!;
    }
    return key;
  }

  isPointer(file: GoFile, node?: Node) {
    if (node?.type === 'pointer_type') return true;
    let key = this.typeKey(file, node);
    const seen = new Set<string>();
    while (this.aliases.has(key) && !seen.has(key)) {
      if (this.pointerAliases.has(key)) return true;
      seen.add(key);
      key = this.aliases.get(key)!;
    }
    return false;
  }

  private index(file: GoFile, node: Node) {
    const name = field(node, 'name')?.text;
    if (node.type === 'function_declaration' && name) {
      if (name === 'init') this.initializers.push({ file, node });
      else this.declare(`${file.pkg}#${name}`, { file, node });
    } else if (node.type === 'method_declaration' && name) {
      const receiver = children(field(node, 'receiver'))[0];
      this.declare(`${this.typeKey(file, field(receiver, 'type'))}.${name}`, { file, node });
    } else if (node.type === 'type_declaration') {
      for (const spec of children(node)) {
        const type = field(spec, 'type');
        const key = `${file.pkg}#${field(spec, 'name')?.text}`;
        if (type) {
          const refs: string[] = [];
          const stack = [type];
          while (stack.length) {
            const current = stack.pop()!;
            if (current.type === 'type_identifier' || current.type === 'qualified_type') refs.push(this.typeKey(file, current));
            else stack.push(...children(current));
          }
          this.typeRefs.set(key, refs);
          this.typeNodes.set(key, { file, node: type });
        }
        if (spec.type === 'type_alias') {
          this.aliases.set(key, this.typeKey(file, type));
          if (type?.type === 'pointer_type') this.pointerAliases.add(key);
        }
        if (type?.type !== 'struct_type') continue;
        const members = new Map<string, GoTypeField>();
        for (const member of children(children(type)[0])) {
          const names = fields(member, 'name');
          const key = this.typeKey(file, field(member, 'type'));
          for (const name of names.length ? names.map(node => node.text) : [key.split('#').at(-1)!]) {
            members.set(name, { type: key, embedded: !names.length });
          }
        }
        this.types.set(key, { fields: members });
      }
    } else if (['var_declaration', 'const_declaration'].includes(node.type)) {
      for (const spec of children(node).flatMap(child => child.type.endsWith('_spec_list') ? children(child) : [child])) {
        const values = children(field(spec, 'value'));
        fields(spec, 'name').forEach((name, index) => {
          const key = `${file.pkg}#${name.text}`;
          if (this.globals.has(key) || constrained(file)) this.variant.add(key);
          this.globals.set(key, { file, node: spec, value: values[index] });
        });
      }
    }
  }

  // A function declared again in a file with build constraints (a platform variant) never replaces the declaration
  // from a file every build includes. Between two constrained files, one the default build excludes (a custom tag
  // such as a code generator's `//go:build wireinject` template) never replaces one it may include.
  private declare(key: string, declaration: Declaration) {
    const previous = this.functions.get(key);
    if (previous && !constrained(previous.file) && constrained(declaration.file)) return;
    if (previous && constrained(previous.file) && defaultBuild(declaration.file) === false && defaultBuild(previous.file) !== false) return;
    this.functions.set(key, declaration);
  }

  sourcePackages(pkg: string) {
    return this.byPackage.get(pkg) ?? [];
  }

  close() {
    for (const file of this.files) file.tree.delete();
    for (const found of this.dependencies.values()) for (const file of found?.files ?? []) file.tree.delete();
    this.dependencies.clear();
    this.parser = undefined;
  }
}

const goos = 'aix android darwin dragonfly freebsd hurd illumos ios js linux nacl netbsd openbsd plan9 solaris wasip1 windows zos';
const goarch = '386 amd64 amd64p32 arm armbe arm64 arm64be loong64 mips mipsle mips64 mips64le mips64p32 mips64p32le ppc ' +
  'ppc64 ppc64le riscv riscv64 s390 s390x sparc sparc64 wasm';
const platform = new Set([...goos.split(' '), ...goarch.split(' ')]);

// The package name an unaliased import of a module outside the analyzed source binds: its last path element without a
// major version suffix (`github.com/go-chi/chi/v5` is chi, `gopkg.in/yaml.v3` is yaml).
export function importName(path: string) {
  const parts = path.split('/');
  if (parts.length > 1 && /^v\d+$/.test(parts.at(-1)!)) parts.pop();
  return parts.at(-1)!.replace(/\.v\d+$/, '');
}

// Whether the default build (no custom tags, any platform) includes a file, from its //go:build line: false only when
// the expression is false whatever the platform, Go version and cgo setting. Undefined when it may be included.
export function defaultBuild(file: GoFile): boolean | undefined {
  const line = buildHeader(file.tree.rootNode).match(/^\s*\/\/go:build\s+(.*?)\s*$/m)?.[1];
  if (!line) return constrained(file) ? undefined : true;
  const tokens = line.match(/\(|\)|!|&&|\|\||[\w.]+/g) ?? [];
  let index = 0;
  // Three-valued: true, false, or undefined for tags set by the platform or toolchain.
  const and = (a: boolean | undefined, b: boolean | undefined) => a === false || b === false ? false : a && b ? true : undefined;
  const or = (a: boolean | undefined, b: boolean | undefined) => a === true || b === true ? true : a === false && b === false ? false : undefined;
  const primary = (): boolean | undefined => {
    const token = tokens[index++];
    if (token === '!') {
      const value = primary();
      return value === undefined ? undefined : !value;
    }
    if (token === '(') {
      const value = disjunction();
      index++;
      return value;
    }
    if (!token) return undefined;
    if (platform.has(token) || /^(?:go1\.\d+|cgo|gc|gccgo|unix)$/.test(token)) return undefined;
    return false;
  };
  const conjunction = () => {
    let value = primary();
    while (tokens[index] === '&&') {
      index++;
      value = and(value, primary());
    }
    return value;
  };
  const disjunction = () => {
    let value = conjunction();
    while (tokens[index] === '||') {
      index++;
      value = or(value, conjunction());
    }
    return value;
  };
  const value = disjunction();
  return value === false ? false : undefined;
}

const buildHeader = (root: Node) => root.text.slice(0, children(root).find(node => node.type === 'package_clause')?.startIndex ?? 0);

// `//go:build ignore` or `// +build ignore`: the conventional marker of a file excluded from every normal build.
function ignored(tree: Tree) {
  return /^\s*\/\/\s*(?:go:build\s+ignore|\+build\s+ignore)\s*$/m.test(buildHeader(tree.rootNode));
}

// A //go:build or // +build line before the package clause, or a GOOS/GOARCH file name suffix.
export function constrained(file: GoFile) {
  const header = buildHeader(file.tree.rootNode);
  return /^\s*\/\/\s*(?:go:build|\+build)\s/m.test(header) ||
    basename(file.path, '.go').split('_').slice(1).some(part => platform.has(part));
}

// The build constraint of a constrained file, as shown to the user: its first build line, else its file name suffix.
export function constraintOf(file: GoFile) {
  const line = buildHeader(file.tree.rootNode).match(/^\s*\/\/\s*((?:go:build|\+build)\s.*?)\s*$/m)?.[1];
  if (line) return `//${line}`;
  const suffix = basename(file.path, '.go').split('_').slice(1).filter(part => platform.has(part));
  return suffix.length ? `_${suffix.join('_')}.go file name` : undefined;
}

export const declarationName = ({ file, node }: Declaration) => {
  const receiver = field(children(field(node, 'receiver'))[0], 'type')?.text.replace(/^\*/, '');
  const name = field(node, 'name')?.text;
  return [receiver || (file.packageName !== 'main' ? file.packageName : ''), name].filter(Boolean).join('.');
};
