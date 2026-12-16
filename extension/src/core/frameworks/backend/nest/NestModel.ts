import { Node, SyntaxKind, ts, type CallExpression, type ClassDeclaration, type Decorator } from 'ts-morph';
import { unresolvedImport } from './NestTsconfig';
import type { BackendIssue, BackendLayer, Site } from '../BackendTypes';
import { bindArguments, common, core, definition, elements, imported, literal, localFunction, opaqueObject, prop, returned,
  substitute, value, type Arguments, type FunctionNode } from './NestSyntax';

export type Enhancer = 'guard' | 'interceptor' | 'pipe';
export type Binding = { conditional?: boolean; unordered?: boolean; ids?: number[]; owner?: string };

const enhancerKinds: Record<string, Enhancer> = { UseGuards: 'guard', UseInterceptors: 'interceptor', UsePipes: 'pipe' };
// @nestjs/common decorators that only define reflect metadata. SerializeOptions returns
// SetMetadata(CLASS_SERIALIZER_OPTIONS, options) (serializer/decorators/serialize-options.decorator.js).
const inert = new Set(['Controller', 'Version', 'HttpCode', 'Header', 'Redirect', 'Render',
  'SerializeOptions', 'Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options', 'All', 'Search', 'Sse']);
// Route-method and Controller decorators set path/method/host metadata; inside applyDecorators they
// can overwrite the route the class or method's own decorator declares, so a composite containing
// one is not modeled.
const routeMethods = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options', 'All', 'Search',
  'Sse', 'RequestMapping', 'Controller']);
// Metadata keys Nest itself reads (@nestjs/common 12.6.2 constants.js): enhancers (__guards__,
// __interceptors__, __pipes__, __exceptionFilters__), route args, path/method/host, module
// metadata and watermarks. SetMetadata with one of these keys changes the request pipeline.
const reservedKeys = new Set(['imports', 'providers', 'controllers', 'exports', 'host', 'path', 'method']);
const reservedKey = (key: string) => reservedKeys.has(key) || /^__.*__$/.test(key) || key.includes(':');

// A SetMetadata key that is a string literal Nest does not read. Anything else is unknown.
function inertKey(node: Node | undefined) {
  const key = literal(node);
  return key !== undefined && !reservedKey(key);
}

// The decorator factory body: a function returning one expression, or a const initializer.
function factoryOf(callee: Node | undefined) {
  const decl = definition(callee);
  const initializer = Node.isVariableDeclaration(decl) ? value(decl.getInitializer()) : undefined;
  const factory = Node.isFunctionDeclaration(decl) ? decl :
    Node.isArrowFunction(initializer) || Node.isFunctionExpression(initializer) ? initializer : undefined;
  const body = factory?.getBody();
  const statements = Node.isBlock(body) ? body.getStatements() : [];
  const inner = Node.isBlock(body) ?
    statements.length === 1 && Node.isReturnStatement(statements[0]) ? statements[0].getExpression() : undefined : body;
  return { factory, initializer, inner };
}

// Reflector.createDecorator(options?) (core/services/reflector.service.js) calls only SetMetadata,
// with a generated key unless options.key is given.
function createDecorator(call: CallExpression) {
  const target = call.getExpression();
  if (!Node.isPropertyAccessExpression(target) || target.getName() !== 'createDecorator' ||
      core(target.getExpression()) !== 'Reflector') return false;
  const args = call.getArguments();
  if (!args.length) return true;
  const options = value(args[0]);
  if (args.length > 1 || !Node.isObjectLiteralExpression(options) || opaqueObject(options)) return false;
  return options.getProperties().every(field => {
    const name = Node.isPropertyAssignment(field) || Node.isShorthandPropertyAssignment(field) ? field.getName() : '';
    return name === 'transform' || name === 'key' && inertKey(prop(options, 'key'));
  });
}

// A decorator call that only sets metadata Nest does not read for routing or enhancers.
export function metadataCall(call: CallExpression, depth = 0): boolean {
  if (depth > 8) return false;
  const name = common(call.getExpression());
  if (name === 'SetMetadata') return inertKey(call.getArguments()[0]);
  if (name === 'applyDecorators') return call.getArguments().every(child => {
    const resolved = value(child);
    return Node.isCallExpression(resolved) && !routeMethods.has(common(resolved.getExpression()) ?? '') &&
      metadataCall(resolved, depth + 1);
  });
  if (name) return inert.has(name);
  return metadataDecorator(call.getExpression(), depth + 1);
}

// A decorator that only sets metadata adds no request layer: a verified metadata-only
// @nestjs/common decorator, Reflector.createDecorator, or a factory returning SetMetadata with an
// unreserved literal key or applyDecorators of only those.
export function metadataDecorator(callee: Node | undefined, depth = 0): boolean {
  const name = common(callee);
  if (name) return inert.has(name);
  if (!callee || depth > 8) return false;
  const { initializer, inner } = factoryOf(callee);
  if (Node.isCallExpression(initializer)) return createDecorator(initializer);
  return Node.isCallExpression(inner) && metadataCall(inner, depth + 1);
}

export class NestModel {
  layers: BackendLayer[] = [];
  issues: BackendIssue[] = [];
  notes = new Set<string>(['# not shown: Nest default body parsers']);
  // Whether the application enables versioning (set before decorators are read).
  versioned = false;
  // Installed package files that decided an inert-module verdict (index freshness inputs).
  packageInputs = new Set<string>();
  private layerKeys = new Map<string, number>();
  private issueKeys = new Set<string>();

  constructor(readonly site: (node: Node) => Site) {}

  issue(reason: string, node: Node | Site, ids?: number[]) {
    const issue = { ...(node instanceof Node ? this.site(node) : node), reason, endpoints: ids };
    const key = JSON.stringify(issue);
    if (!this.issueKeys.has(key)) {
      this.issueKeys.add(key);
      this.issues.push(issue);
    }
  }

  add(layer: BackendLayer) {
    const key = JSON.stringify(layer);
    const existing = this.layerKeys.get(key);
    if (existing !== undefined) return existing;
    const id = this.layers.push(layer) - 1;
    this.layerKeys.set(key, id);
    return id;
  }

  bind(nodes: Node[], kind: BackendLayer['kind'], scope: BackendLayer['scope'],
       site: Node, via: string[], context: Binding = {}, flatten = true) {
    const unresolved = (node: Node) => this.issue(`${kind} binding unresolved`, node, context.ids);
    const output: number[] = [];
    const flags: NonNullable<BackendLayer['flags']> = [];
    if (context.conditional) flags.push('cond');
    if (context.unordered) flags.push('unordered');
    for (const node of elements(nodes, unresolved, flatten)) {
      const resolved = value(node);
      const invocation = Node.isCallExpression(resolved) || Node.isNewExpression(resolved);
      const callee = invocation ? resolved.getExpression() : resolved;
      const decl = definition(callee);
      // A binding imported from a package (not a relative or path-mapped project file) is shown
      // as a library-provided layer.
      const library = callee?.getSymbol()?.getDeclarations().map(entry => {
        if (!Node.isImportSpecifier(entry) && !Node.isImportClause(entry) && !Node.isNamespaceImport(entry)) return;
        const path = entry.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue() ?? "";
        const target = definition(Node.isPropertyAccessExpression(callee) ? callee.getExpression() : callee);
        const local = target && !target.getSourceFile().isDeclarationFile() &&
          !/[\\/]node_modules[\\/]/.test(target.getSourceFile().getFilePath());
        return path.startsWith('.') || path.startsWith('/') || local ? undefined :
          /^(?:@[\w.-]+\/)?[\w.-]+(?:\/.*)?$/.test(path) ? `library ${path}` : `import ${path}`;
      }).find(Boolean);
      const external = !!library;
      // A package-looking specifier that neither resolves nor names a declared or installed package is a project
      // import (typically a path alias) that could not be followed, not a library.
      if (library) {
        const importNode = callee?.getSymbol()?.getDeclarations()[0]?.getFirstAncestorByKind(SyntaxKind.ImportDeclaration);
        if (importNode && unresolvedImport(importNode)) this.issue(`${kind} import unresolved`, importNode, context.ids);
      }
      const callable = Node.isFunctionDeclaration(decl) || Node.isClassDeclaration(decl) ||
        Node.isFunctionExpression(resolved) || Node.isArrowFunction(resolved);
      if (!callee || !(callable || external || invocation && decl && !Node.isParameterDeclaration(decl))) {
        unresolved(node);
        continue;
      }
      const defSite = decl && !decl.getSourceFile().isDeclarationFile() ? this.site(decl) : undefined;
      const args = invocation ? resolved.getArguments().map(arg => arg.getText()).join(', ') : undefined;
      if (Node.isCallExpression(resolved) && decl && !decl.getSourceFile().isDeclarationFile() &&
          !external) {
        this.issue(`${kind} factory result unresolved`, resolved, context.ids);
        if (kind === 'middleware') continue;
      }
      output.push(this.add({
        ...this.site(site), kind, scope, ...context.owner ? { owner: context.owner } : {}, name: callee.getText(),
        call: args !== undefined ? `(${Node.isNewExpression(resolved) ? 'new' + (args ? ' ' : '') : ''}${args})` : undefined,
        def: defSite && [defSite.file, defSite.line], via: library ? [...via, library] : via,
        flags: flags.length ? flags : undefined
      }));
    }
    return output;
  }

  decorators(node: { getDecorators(): import('ts-morph').Decorator[] }, scope: 'controller' | 'method', ids: number[]) {
    const out: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
    // Applies one decorator expression. `call` is the decorator call (absent for a bare
    // decorator), `chain` the custom decorators it was reached through, and `params` the
    // arguments bound to the enclosing factory's parameters.
    const apply = (decorator: Decorator, callee: Node, call: CallExpression | undefined, chain: string[],
                   params: Arguments | undefined, depth: number): boolean => {
      const name = common(callee);
      if (name) {
        const kind = enhancerKinds[name];
        if (kind) {
          const args = call && substitute(call.getArguments(), params);
          if (!args) return false;
          out[kind].push(...this.bind(args, kind, scope, decorator,
            [`@${name}`, ...chain.length ? [`via ${chain.map(entry => '@' + entry).join(' > ')}`] : []], { ids }));
          return true;
        }
        if (name === 'UseFilters') {
          this.notes.add('# not shown: exception filters (error path)');
          return true;
        }
        // applyDecorators applies its decorators in argument order
        // (@nestjs/common decorators/core/apply-decorators.js:15-20).
        if (name === 'applyDecorators') {
          const children = call && substitute(call.getArguments(), params);
          if (!children) return false;
          let resolved = true;
          for (const child of children) {
            const inner = Node.isSpreadElement(child) ? undefined : value(child);
            if (Node.isCallExpression(inner)) resolved = apply(decorator, inner.getExpression(), inner, chain, params, depth + 1) && resolved;
            else resolved = false;
          }
          return resolved;
        }
        // Route paths read only a direct @Version, so a version applied through a composite
        // would leave the indexed path wrong once versioning is enabled.
        if (name === 'Version' && depth > 0 && this.versioned) {
          this.issue('route version set through a composite decorator unresolved', decorator, ids);
          return true;
        }
        // A route-method or Controller decorator inside a composite can overwrite the declared route.
        if (depth > 0 && routeMethods.has(name)) return false;
        // SetMetadata with a key Nest does not read only sets metadata (see metadataCall).
        return call ? metadataCall(call) : inert.has(name);
      }
      if (imported(callee, '@nestjs/swagger')) return true;
      // Reflector.createDecorator only sets metadata. Local factories are expanded below so the
      // composite route and Version checks still run on what they return.
      const { initializer } = factoryOf(callee);
      if (Node.isCallExpression(initializer) && createDecorator(initializer)) return true;
      if (depth > 8) return false;
      let head = callee;
      while (Node.isCallExpression(head)) head = head.getExpression();
      const label = Node.isIdentifier(head) || Node.isPropertyAccessExpression(head) ? head.getText() : '?';
      if (!call) {
        if (Node.isCallExpression(callee)) return false;
        // A bare decorator that names a const holding a decorator expression, or a hand-written decorator function.
        const decl = definition(callee);
        const init = Node.isVariableDeclaration(decl) && decl.getVariableStatement()?.getDeclarationKind() === 'const' ?
          value(decl.getInitializer()) : undefined;
        if (Node.isCallExpression(init)) return apply(decorator, init.getExpression(), init, [...chain, label], undefined, depth + 1);
        const fn = localFunction(callee);
        return !!fn && imperative(decorator, fn, new Map(), [...chain, label], depth + 1);
      }
      const made = produced(call, params, depth);
      const inner = made && returned(made.fn);
      if (made && Node.isCallExpression(inner)) return apply(decorator, inner.getExpression(), inner, [...chain, label], made.bound, depth + 1);
      return !!made && (Node.isArrowFunction(inner) || Node.isFunctionExpression(inner)) &&
        imperative(decorator, inner, made.bound, [...chain, label], depth + 1);
    };
    // The local function a decorator factory call (possibly curried: `F(a)(b)`) returns from, with the
    // parameters of every factory level bound to the call's arguments.
    const produced = (call: CallExpression, params: Arguments | undefined, depth: number):
        { fn: FunctionNode; bound: Arguments } | undefined => {
      if (depth > 8) return;
      const callee = call.getExpression();
      const outer = Node.isCallExpression(callee) ? produced(callee, params, depth + 1) : undefined;
      const result = outer && returned(outer.fn);
      const fn = !Node.isCallExpression(callee) ? localFunction(callee) :
        Node.isArrowFunction(result) || Node.isFunctionExpression(result) ? result : undefined;
      const args = substitute(call.getArguments(), params);
      const bound = fn && args && bindArguments(fn, args);
      return bound && { fn, bound: new Map([...outer?.bound ?? [], ...bound]) };
    };
    // A hand-written decorator `(target, key?, descriptor?) => { Dec(args)(target, key, descriptor); ... }`
    // applies each Nest decorator in statement order, as applyDecorators does. Any other statement, or a
    // call that does not pass the decorator's own parameters through, may apply something unmodeled.
    const imperative = (decorator: Decorator, fn: FunctionNode, params: Arguments, chain: string[], depth: number) => {
      const parameters = fn.getParameters();
      const own = (arg: Node, index: number) => Node.isIdentifier(arg) && definition(arg) === parameters[index];
      const fail = (node: Node) => {
        unresolvedInner ??= node.getText().replace(/\s+/g, ' ').slice(0, 80);
        return false;
      };
      if (fn.isAsync() || !Node.isArrowFunction(fn) && fn.isGenerator() || !parameters.length || parameters.length > 3 ||
          parameters.some(parameter => parameter.isRestParameter() || !Node.isIdentifier(parameter.getNameNode()))) return false;
      const body = fn.getBody();
      if (!body) return false;
      const statements = Node.isBlock(body) ? body.getStatements() : [body];
      let resolved = true;
      for (const statement of statements) {
        if (Node.isEmptyStatement(statement)) continue;
        const expression = Node.isExpressionStatement(statement) ? statement.getExpression() : statement;
        const target = Node.isCallExpression(expression) ? expression.getExpression() : undefined;
        const args = Node.isCallExpression(expression) ? expression.getArguments() : [];
        // On a method, Nest's Use* decorators read the descriptor (without it they write class metadata).
        if (!Node.isCallExpression(target) || args.length !== parameters.length || !args.every(own) ||
            scope === 'method' && args.length < 3) {
          resolved = fail(statement);
          continue;
        }
        if (!apply(decorator, target.getExpression(), target, chain, params, depth)) resolved = fail(target);
      }
      return resolved;
    };
    let unresolvedInner: string | undefined;
    // TypeScript invokes stacked decorators from bottom to top.
    for (const decorator of node.getDecorators().reverse()) {
      const call = decorator.getCallExpression();
      const callee = call?.getExpression() ?? decorator.getExpression();
      unresolvedInner = undefined;
      if (!apply(decorator, callee, call, [], undefined, 0)) {
        this.issue(`custom decorator ${decorator.getName()} not resolved${unresolvedInner ? `: ${unresolvedInner}` : ''}`, decorator, ids);
      }
    }
    return out;
  }
}

export function classValue(node: Node | undefined): ClassDeclaration | undefined {
  const resolved = value(node);
  let decl = definition(resolved);
  // `(await import('./x')).XModule`, `mod.XModule` with `const mod = await import('./x')`, and
  // `const { XModule } = await import('./x')`.
  if (Node.isPropertyAccessExpression(resolved) && !Node.isClassDeclaration(decl)) {
    decl = dynamicExport(value(resolved.getExpression()), resolved.getName()) ?? decl;
  } else if (Node.isBindingElement(decl) && !decl.getDotDotDotToken()) {
    const holder = decl.getParent()?.getParent();
    if (Node.isObjectBindingPattern(decl.getParent()) && Node.isVariableDeclaration(holder) &&
        holder.getVariableStatement()?.getDeclarationKind() === 'const') {
      decl = dynamicExport(value(holder.getInitializer()), decl.getPropertyNameNode()?.getText() ?? decl.getName());
    }
  }
  if (Node.isClassDeclaration(decl)) return decl;
}

// The declaration a project file exports as `name`, for `import(path)` with a literal or const path.
function dynamicExport(call: Node | undefined, name: string) {
  if (!Node.isCallExpression(call) || call.getExpression().getKind() !== SyntaxKind.ImportKeyword) return;
  const specifier = literal(call.getArguments()[0]);
  if (specifier === undefined) return;
  const file = call.getSourceFile();
  const project = file.getProject();
  const resolved = ts.resolveModuleName(specifier, file.getFilePath(), project.getCompilerOptions(), ts.sys).resolvedModule;
  const target = resolved && project.getSourceFile(resolved.resolvedFileName);
  if (!target || target.isDeclarationFile()) return;
  return target.getExportedDeclarations().get(name)?.[0];
}
