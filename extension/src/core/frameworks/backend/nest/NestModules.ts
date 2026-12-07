import { createRequire } from 'node:module';
import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { Node, Project, SyntaxKind, ts, type ClassDeclaration, type ClassExpression, type Statement } from 'ts-morph';
import { classValue, NestModel, type Enhancer } from './NestModel';
import { array, common, core, definition, functionScope, imported, literal, metadataArray, localFunction, opaqueObject, prop, returned, unmutated,
  value, type FunctionNode } from './NestSyntax';
import { joinPath } from '../PathMatch';
import { staticModules, type EnvDefault } from './NestImports';
import { inertPackage, packageName } from './NestPackages';

const providerKinds: Record<string, Enhancer> = { APP_GUARD: 'guard', APP_INTERCEPTOR: 'interceptor', APP_PIPE: 'pipe' };
const inertDynamicModules: Record<string, string[]> = { '@nestjs/typeorm': ['TypeOrmModule'], '@nestjs/mongoose': ['MongooseModule'],
  '@nestjs/config': ['ConfigModule'] };

// The installed package a module expression (Module, Module.register(...), ns.Module) is imported from.
function packageModule(node: Node | undefined) {
  let root = Node.isCallExpression(node) ? node.getExpression() : node;
  while (Node.isPropertyAccessExpression(root)) root = root.getExpression();
  if (!Node.isIdentifier(root)) return;
  const declaration = root.getSymbol()?.getDeclarations()[0];
  const specifier = declaration?.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue();
  const name = specifier && packageName(specifier);
  if (!name || name === '@nestjs/common' || name === '@nestjs/core') return;
  // A tsconfig baseUrl/paths alias can make the same text name a local file (src/config/...) while
  // an unrelated package of that name sits in node_modules: if TypeScript resolves the import
  // outside node_modules, it is not that package.
  const file = root.getSourceFile();
  const resolved = ts.resolveModuleName(specifier, file.getFilePath(), file.getProject().getCompilerOptions(), ts.sys).resolvedModule;
  if (resolved && !/[\\/]node_modules[\\/]/.test(resolved.resolvedFileName)) return;
  const reference = Node.isCallExpression(node) && Node.isPropertyAccessExpression(node.getExpression())
    ? (node.getExpression() as import('ts-morph').PropertyAccessExpression).getExpression() : node;
  const exported = Node.isImportSpecifier(declaration) ? declaration.getName()
    : Node.isPropertyAccessExpression(reference) ? reference.getName() : undefined;
  return { specifier, from: dirname(file.getFilePath()), file, exported };
}

function fieldValue(object: Node, field: Node) {
  if (Node.isPropertyAssignment(field)) return field.getInitializer();
  if (Node.isShorthandPropertyAssignment(field)) return prop(object, field.getName());
}

// Literal data that cannot name a provider, class or function: strings, numbers, booleans,
// null/undefined, process.env reads, and arrays/objects of those.
function plainData(node: Node | undefined, depth = 0): boolean {
  if (depth > 8) return false;
  const resolved = value(node);
  if (!resolved) return false;
  if (Node.isStringLiteral(resolved) || Node.isNoSubstitutionTemplateLiteral(resolved) || Node.isNumericLiteral(resolved) ||
      Node.isTrueLiteral(resolved) || Node.isFalseLiteral(resolved) || Node.isNullLiteral(resolved)) return true;
  if (Node.isIdentifier(resolved)) return resolved.getText() === 'undefined' && !definition(resolved);
  if (Node.isPrefixUnaryExpression(resolved)) return Node.isNumericLiteral(resolved.getOperand());
  if (Node.isPropertyAccessExpression(resolved)) {
    const object = resolved.getExpression();
    return Node.isPropertyAccessExpression(object) && object.getName() === 'env' && object.getExpression().getText() === 'process';
  }
  if (Node.isArrayLiteralExpression(resolved)) return resolved.getElements().every(element => plainData(element, depth + 1));
  if (Node.isObjectLiteralExpression(resolved)) {
    return !opaqueObject(resolved) && resolved.getProperties().every(field => plainData(fieldValue(resolved, field), depth + 1));
  }
  return false;
}

type Metadata = Map<string, Node>;
type FactoryResult = { returns: Metadata[]; partial: boolean; promise: boolean };

// Ignore returns in nested functions and detect fallthrough on simple if/else branches.
function alwaysReturns(statement: Statement): boolean {
  if (Node.isReturnStatement(statement)) return true;
  if (Node.isBlock(statement)) return statement.getStatements().some(alwaysReturns);
  if (!Node.isIfStatement(statement)) return false;
  const alternative = statement.getElseStatement();
  return !!alternative && alwaysReturns(statement.getThenStatement()) && alwaysReturns(alternative);
}

function awaits(node: Node | undefined, seen = new Set<Node>()): boolean {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (Node.isAwaitExpression(node)) return true;
  if (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) ||
      Node.isSatisfiesExpression(node) || Node.isNonNullExpression(node)) return awaits(node.getExpression(), seen);
  const declaration = Node.isIdentifier(node) ? definition(node) : undefined;
  return Node.isVariableDeclaration(declaration) && declaration.getVariableStatement()?.getDeclarationKind() === 'const' &&
    awaits(declaration.getInitializer(), seen);
}

function promiseValue(node: Node | undefined) {
  if (!Node.isCallExpression(node)) return;
  const access = node.getExpression();
  if (!Node.isPropertyAccessExpression(access) || access.getName() !== 'resolve' || node.getArguments().length !== 1) return;
  const receiver = access.getExpression();
  const decl = definition(receiver);
  if (receiver.getText() === 'Promise' && (!decl || /[\/]lib\.[^/]+\.d\.ts$/.test(decl.getSourceFile().getFilePath()))) {
    return node.getArguments()[0];
  }
}

function factoryReader() {
  const cache = new Map<Node, FactoryResult | undefined>();
  const active = new Set<Node>();
  const read = (call: Node | undefined): FactoryResult | undefined => {
    if (!Node.isCallExpression(call)) return;
    const callee = call.getExpression();
    if (!Node.isPropertyAccessExpression(callee)) return;
    const type = classValue(callee.getExpression()) ??
      (Node.isThisExpression(callee.getExpression()) ? callee.getFirstAncestorByKind(SyntaxKind.ClassDeclaration) : undefined);
    if (!type || type.getSourceFile().isDeclarationFile() || /[\\/]node_modules[\\/]/.test(type.getSourceFile().getFilePath())) return;
    const method = type.getStaticMethod(callee.getName());
    const body = method?.getBody();
    if (!method || !Node.isBlock(body) || method.isGenerator() || active.has(method)) return;
    if (cache.has(method)) return cache.get(method);
    active.add(method);
    let promise = method.isAsync();
    let partial = !alwaysReturns(body);
    const fold = (expression: Node | undefined, spreading = false, depth = 0): Metadata[] => {
      if (depth > 12 || !unmutated(expression, reference => {
        const parent = reference.getParent();
        return Node.isReturnStatement(parent) || Node.isSpreadAssignment(parent) ||
          Node.isCallExpression(parent) && promiseValue(parent) === reference;
      })) return [];
      const resolved = value(expression);
      const promised = promiseValue(resolved);
      if (promised && (!spreading || awaits(expression))) {
        promise ||= !spreading && !awaits(expression);
        return fold(promised, false, depth + 1);
      }
      if (Node.isCallExpression(resolved)) {
        const result = read(resolved);
        if (!result || spreading && result.promise && !awaits(expression)) return [];
        if (!spreading && !awaits(expression)) promise ||= result.promise;
        partial ||= result.partial;
        return result.returns;
      }
      if (!Node.isObjectLiteralExpression(resolved)) return [];
      let objects = [new Map<string, Node>()];
      for (const property of resolved.getProperties()) {
        if (Node.isSpreadAssignment(property)) {
          const bases = fold(property.getExpression(), true, depth + 1);
          if (!bases.length) {
            partial = true;
            objects = [new Map()];
          } else {
            if (objects.length * bases.length > 32) return [];
            objects = objects.flatMap(object => bases.map(base => new Map([...object, ...base])));
          }
        } else if ((Node.isPropertyAssignment(property) || Node.isShorthandPropertyAssignment(property)) &&
                   !Node.isComputedPropertyName(property.getNameNode())) {
          const field = Node.isPropertyAssignment(property) ? property.getInitializer() : property;
          const key = property.getNameNode();
          if (field) for (const object of objects) object.set(literal(key) ?? property.getName(), field);
        } else {
          partial = true;
          objects = [new Map()];
        }
      }
      // Resolve `this` before handing the fields to a caller spreading this result.
      for (const object of objects) if (Node.isThisExpression(value(metadataValue(object.get('module'))))) {
        object.set('module', type);
      }
      return objects;
    };
    const returns: Metadata[] = [];
    for (const statement of body.getDescendantsOfKind(SyntaxKind.ReturnStatement)) {
      if (statement.getFirstAncestor(parent => functionScope(parent)) !== method) continue;
      const objects = fold(statement.getExpression());
      partial ||= !objects.length;
      returns.push(...objects);
    }
    active.delete(method);
    const result = returns.length ? { returns, partial, promise } : undefined;
    cache.set(method, result);
    return result;
  };
  return read;
}

function metadataValue(node: Node | undefined) {
  return Node.isShorthandPropertyAssignment(node) ? prop(node.getParent(), node.getName()) : node;
}

function enhancerName(provider: Node) {
  const token = value(prop(provider, 'provide'));
  return core(token) ?? literal(token);
}

function sameImport(a: Node, b: Node) {
  const type = classValue(a);
  return type ? type === classValue(b) : value(a) === value(b);
}

export type MiddlewareModule = {
  type: ClassDeclaration | ClassExpression;
  imports: Set<MiddlewareModule>;
  dynamicImports?: Set<MiddlewareModule>;
  global?: boolean;
  library?: string;
};

export function nestModules(root: Node | undefined, model: NestModel) {
  // `runtime` lists controllers a dynamic module's returned metadata adds on some branches only.
  // `global` is undefined when a dynamic module return may set it (`{ module: X, global: ... }`).
  const modules: { type: ClassDeclaration; controllers: ClassDeclaration[]; runtime?: Map<ClassDeclaration, Node>; global?: boolean }[] = [];
  const moduleEntries = new Map<ClassDeclaration, typeof modules[number]>();
  // How each module class was imported: as the class itself or through a call of its own static method.
  const reached = new Map<ClassDeclaration, string>();
  const paths = new Map<ClassDeclaration, string>();
  const globals: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
  const scoped: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
  const visited = new Map<MiddlewareModule['type'], Map<string, MiddlewareModule>>();
  const middleware: MiddlewareModule[] = [];
  let packageProject: Project | undefined;
  const link = (type: MiddlewareModule['type'], via: string, parent?: MiddlewareModule, eager = false) => {
    const instances = visited.get(type) ?? new Map<string, MiddlewareModule>();
    let instance = instances.get(via);
    const seen = !!instance;
    if (!instance) {
      instance = { type, imports: new Set() };
      instances.set(via, instance);
      visited.set(type, instances);
      middleware.push(instance);
    }
    parent?.imports.add(instance);
    if (parent && eager) (parent.dynamicImports ??= new Set()).add(instance);
    return { instance, seen };
  };
  const readFactory = factoryReader();

  const routerPaths = (routes: Node | undefined, prefix = '', nested = false) => {
    for (const node of array(routes, node => model.issue('RouterModule paths unresolved', node))) {
      const route = value(node);
      // A child given as a module class takes its parent's path
      // (core router/utils/flatten-route-paths.util.js:13-18).
      const child = nested ? classValue(node) : undefined;
      if (child) {
        if (paths.has(child)) model.issue('multiple RouterModule paths', node);
        paths.set(child, joinPath(prefix));
        continue;
      }
      const routePath = literal(prop(route, 'path'));
      const module = classValue(prop(route, 'module'));
      if (routePath === undefined || !route || opaqueObject(route)) {
        model.issue('RouterModule path unresolved', node);
        if (module) paths.set(module, joinPath(prefix, '<?>'));
        continue;
      }
      const path = joinPath(prefix, routePath);
      if (module) {
        if (paths.has(module)) model.issue('multiple RouterModule paths', node);
        paths.set(module, path);
      } else if (prop(route, 'module')) model.issue('RouterModule module unresolved', node);
      routerPaths(prop(route, 'children'), path, true);
    }
  };

  // Module imports, including spreads of local functions that build the list (see NestImports).
  const imports = (node: Node | undefined) => {
    if (!node) return [];
    const unknown = (entry: Node) => model.issue('module imports unresolved', entry);
    const evaluated = (entry: Node) => {
      const defaults: EnvDefault[] = [];
      const result = staticModules(entry, unknown, defaults);
      // Deploy-time environments are never visible here, so the default-taking answer stays partial.
      for (const { name, fallback, node: site } of defaults)
        model.issue(`module imports assume process.env.${name} unset${fallback === undefined ? '' : ` (default ${JSON.stringify(fallback)})`}`, site);
      return result;
    };
    // A named list goes through staticModules, which rejects lists mutated or aliased anywhere.
    if (!Node.isArrayLiteralExpression(node)) return evaluated(node);
    return node.getElements().flatMap(element => Node.isSpreadElement(element) ? evaluated(element) : [element]);
  };

  // A module from an installed package whose JavaScript cannot bind HTTP layers adds none.
  const installed = (resolved: Node | undefined, entry: Node, parent?: MiddlewareModule, eager = false) => {
    const pkg = packageModule(resolved);
    if (!pkg) return false;
    if (!inertPackage(pkg.from, pkg.specifier, model.packageInputs)) {
      return !Node.isCallExpression(resolved) && installedMiddleware(pkg, entry, parent, eager);
    }
    if (Node.isCallExpression(resolved)) {
      for (const argument of resolved.getArguments()) {
        const options = value(argument);
        // Options can carry providers (APP_GUARD, extraProviders, useFactory/useClass ...) or
        // modules (imports) the package may or may not register, conditionally or verbatim; only
        // plain data is accepted. Imports are still visited so their routes are shown.
        const object = Node.isObjectLiteralExpression(options) && !opaqueObject(options) ? options : undefined;
        if (object && object.getProperties().every(field => plainData(fieldValue(object, field)))) continue;
        model.issue('dynamic module options unresolved', argument);
        if (object) for (const dependency of array(prop(object, 'imports'), () => {})) visit(dependency, parent);
      }
    }
    return true;
  };

  // Read only the resolved runtime entry, and never load or execute a package to inspect it.
  const installedMiddleware = (pkg: NonNullable<ReturnType<typeof packageModule>>, entry: Node,
    parent: MiddlewareModule | undefined, eager: boolean) => {
    if (!pkg.exported) return false;
    let source;
    try {
      const file = createRequire(pkg.file.getFilePath()).resolve(pkg.specifier);
      if (!/\.[cm]?js$/.test(file) || statSync(file).size > 512_000) return false;
      model.packageInputs.add(file);
      const project = packageProject ??= new Project({ compilerOptions: { allowJs: true, noResolve: true, noLib: true } });
      source = project.getSourceFile(file) ?? project.addSourceFileAtPath(file);
    } catch {
      return false;
    }
    const classAt = (node: Node) => {
      const declaration = definition(node);
      const initializer = Node.isVariableDeclaration(declaration) ? declaration.getInitializer() : node;
      return Node.isClassExpression(initializer) ? initializer : classValue(node);
    };
    const assignments = source.getStatements().filter(Node.isExpressionStatement).map(statement => statement.getExpression())
      .filter(Node.isBinaryExpression).filter(expression => expression.getOperatorToken().getKind() === SyntaxKind.EqualsToken &&
        ['exports.' + pkg.exported, 'module.exports.' + pkg.exported].includes(expression.getLeft().getText()));
    const exported = source.getExportedDeclarations().get(pkg.exported)?.find(Node.isClassDeclaration);
    const classes = new Set(assignments.map(assignment => classAt(assignment.getRight())).filter(type => type !== undefined));
    const type = classes.size === 1 ? [...classes][0] : classes.size === 0 ? exported : undefined;
    if (!type?.getInstanceMethod('configure')) return false;
    const { instance } = link(type, 'static', parent, eager);
    instance.library = pkg.specifier;
    // Reading configure does not establish the compiled module's decorators, imports or other bindings.
    model.issue('module import unresolved', entry);
    return true;
  };

  const visit = (entry: Node, parent?: MiddlewareModule, eager = false): void => {
    const initial = value(entry);
    const resolved = value(promiseValue(initial) ?? initial);
    const type = classValue(resolved);
    if (!type) {
      if (Node.isCallExpression(resolved)) {
        const callee = resolved.getExpression();
        if (common(callee) === 'forwardRef') {
          const fn = resolved.getArguments()[0];
          const body = Node.isArrowFunction(fn) ? fn.getBody() : undefined;
          if (body && !Node.isBlock(body) && classValue(body)) return visit(body, parent, eager);
        }
        if (Node.isPropertyAccessExpression(callee)) {
          if (core(callee.getExpression()) === 'RouterModule' && callee.getName() === 'register') {
            const routes = resolved.getArguments()[0];
            if (routes) routerPaths(routes);
            else model.issue('RouterModule paths unresolved', resolved);
            return;
          }
          if (Object.entries(inertDynamicModules).some(([pkg, names]) =>
            names.includes(imported(callee.getExpression(), pkg) ?? '')) &&
            /^(?:forRoot|forFeature)(?:Async)?$/.test(callee.getName())) return;
        }
      }
      const dynamic = readFactory(resolved);
      // Each evaluated call returns a fresh object, and Nest 11's default by-reference module key gives each its own
      // instance (injector/opaque-key-factory/by-reference-module-opaque-key-factory, 11.1.29), so two calls with the
      // same text are still two instances; a call reached through one shared binding is one.
      if (dynamic) {
        const byType = new Map<ClassDeclaration, Metadata[]>();
        let partial = dynamic.partial;
        for (const object of dynamic.returns) {
          const field = object.get('module');
          const module = Node.isClassDeclaration(field) ? field : classValue(metadataValue(field));
          if (!module) {
            partial = true;
            continue;
          }
          const returns = byType.get(module) ?? [];
          returns.push(object);
          byType.set(module, returns);
        }
        if (partial || byType.size !== 1) model.issue('module import unresolved', entry);
        const via = `${resolved!.getSourceFile().getFilePath()}:${resolved!.getStart()}`;
        for (const [module, returns] of byType) visitModule(module, entry, via, parent, eager, returns);
        return;
      }
      if (installed(resolved, entry, parent, eager)) return;
      model.issue('module import unresolved', entry);
      return;
    }
    if (type.getSourceFile().isDeclarationFile() && installed(resolved, entry, parent, eager)) return;
    visitModule(type, entry, 'static', parent, eager);
  };

  // Nest merges a dynamic module's returned metadata after the class's static @Module metadata
  // (core scanner.js reflectImports/reflectProviders/reflectControllers, 11.1.29:113-137), and awaits
  // a Promise of one (scanner.js:47, injector/compiler.js:12).
  const visitModule = (type: ClassDeclaration, entry: Node, via: string, parent: MiddlewareModule | undefined, eager: boolean, returns?: Metadata[]) => {
    // The class itself and each distinct dynamic module of it are separate module instances, each
    // registering the class's controllers and middleware.
    const previous = reached.get(type);
    if (previous !== undefined && previous !== via) model.issue('module imported as more than one module instance', entry);
    if (previous === undefined) reached.set(type, via);
    const { instance, seen } = link(type, via, parent, eager);
    if (seen) return;
    const decorator = type.getDecorators().find(decorator => common(decorator.getCallExpression()?.getExpression()) === 'Module');
    const metadata = value(decorator?.getArguments()[0]);
    if (!metadata || opaqueObject(metadata)) model.issue('module metadata unresolved', decorator ?? entry);
    if (type.getExtends()) model.issue('inherited module configuration unresolved', type);
    // Deploy-time environments are never visible here, so an answer taking the unset default stays partial.
    const assumed = (key: string) => (name: string, node: Node) => model.issue(`${key} assume process.env.${name} unset`, node);
    const controllers = array(prop(metadata, 'controllers'), node => model.issue('controllers unresolved', node), assumed('controllers')).flatMap(node => {
      const controller = classValue(node);
      if (!controller) model.issue('controller unresolved', node);
      return controller ? [controller] : [];
    });
    const runtime = new Map<ClassDeclaration, Node>();
    let dynamicImports: Node[] = [];
    let dynamicProviders: Node[] = [];
    let global: boolean | undefined = type.getDecorators().some(decorator => common(decorator.getCallExpression()?.getExpression()) === 'Global');
    if (returns) {
      const unresolved = (node: Node) => model.issue('dynamic module metadata depends on runtime', node);
      const providersUnresolved = (node: Node) => model.issue('dynamic module providers may register global enhancers', node);
      const lists = (key: string, unknown = unresolved) => returns.map(result => {
        const field = result.get(key);
        return field ? metadataArray(field, unknown) : [];
      });
      const controllerLists = lists('controllers').map(list => list.flatMap(node => {
        const controller = classValue(node);
        if (!controller) unresolved(node);
        return controller ? [{ controller, node }] : [];
      }));
      for (const { controller, node } of controllerLists.flat()) {
        if (controllers.includes(controller)) continue;
        controllers.push(controller);
        if (controllerLists.some(list => !list.some(other => other.controller === controller))) runtime.set(controller, node);
      }
      const importLists = lists('imports');
      dynamicImports = importLists[0];
      for (const list of importLists.slice(1)) {
        if (list.length !== importLists[0].length || list.some((node, index) => !sameImport(node, importLists[0][index]))) unresolved(entry);
        dynamicImports = [...dynamicImports, ...list.filter(node => !dynamicImports.some(other => sameImport(node, other)))];
      }
      const providerLists = lists('providers', providersUnresolved).map(list => list.filter(node => {
        const provider = value(node);
        if (classValue(provider)) return false;
        if (!Node.isObjectLiteralExpression(provider) || opaqueObject(provider)) {
          providersUnresolved(node);
          return false;
        }
        const token = value(prop(provider, 'provide'));
        const name = enhancerName(provider);
        if (name !== undefined) return Object.prototype.hasOwnProperty.call(providerKinds, name) || name === 'APP_FILTER';
        if (!classValue(token) && !(Node.isCallExpression(token) && token.getExpression().getText() === 'Symbol')) providersUnresolved(node);
        return false;
      }));
      dynamicProviders = providerLists[0];
      for (const list of providerLists.slice(1)) {
        if (list.length !== providerLists[0].length || list.some((node, index) => value(node) !== value(providerLists[0][index]))) providersUnresolved(entry);
        dynamicProviders = [...dynamicProviders, ...list.filter(node => !dynamicProviders.some(other => value(node) === value(other)))];
      }
      for (const list of lists('exports')) for (const node of list) {
        const exported = value(node);
        if (classValue(exported) || literal(exported) !== undefined ||
            Node.isObjectLiteralExpression(exported) && !opaqueObject(exported) &&
            (enhancerName(exported) !== undefined || classValue(prop(exported, 'provide')))) continue;
        const factory = readFactory(exported);
        if (!factory || factory.partial || factory.returns.some(result => !result.has('module'))) unresolved(node);
      }
      const flags = returns.map(result => {
        if (!result.has('global')) return false;
        const flag = value(metadataValue(result.get('global')));
        return Node.isTrueLiteral(flag) ? true : Node.isFalseLiteral(flag) ? false : undefined;
      });
      const returnedGlobal = flags.every(flag => flag === flags[0]) ? flags[0] : undefined;
      if (returnedGlobal === undefined) unresolved(entry);
      global ||= returnedGlobal;
    }
    instance.global = global;
    const existing = moduleEntries.get(type);
    if (existing) {
      for (const controller of controllers) if (!existing.controllers.includes(controller)) {
        existing.controllers.push(controller);
        const site = runtime.get(controller);
        if (site) (existing.runtime ??= new Map()).set(controller, site);
      }
      if (existing.global !== global) existing.global = undefined;
    } else {
      const module = { type, controllers, global, ...runtime.size ? { runtime } : {} };
      modules.push(module);
      moduleEntries.set(type, module);
    }
    // Nest scans modules depth-first and scans each module's providers in declaration order.
    const providers = array(prop(metadata, 'providers'), node => model.issue('providers unresolved', node), assumed('providers'));
    for (const node of [...providers, ...dynamicProviders]) {
      const provider = value(node);
      if (Node.isObjectLiteralExpression(provider)) {
        if (opaqueObject(provider)) model.issue('provider metadata unresolved', node);
        const token = value(prop(provider, 'provide'));
        const name = core(token) ?? literal(token);
        if (!name && token && !definition(token) && !Node.isNewExpression(token)) model.issue('provider token unresolved', token);
        if (!name) continue;
        const filter = name === 'APP_FILTER';
        const kind = filter ? 'filter' : providerKinds[name];
        if (filter) model.notes.add('# not shown: exception filters (error path)');
        if (!kind) continue;
        const factory = prop(provider, 'useFactory');
        // A factory provider is the instance its factory returns (Nest injector instantiateClass
        // calls `useFactory(...deps)`); `() => new X(...)` registers an X.
        const produced = factory && value(returned(localFunction(factory) ??
          (Node.isArrowFunction(value(factory)) || Node.isFunctionExpression(value(factory)) ? value(factory) as FunctionNode : undefined)));
        const implementation = prop(provider, 'useClass') ?? prop(provider, 'useValue') ?? prop(provider, 'useExisting') ??
          (Node.isNewExpression(produced) || Node.isObjectLiteralExpression(produced) ? produced : undefined);
        const scope = value(prop(provider, 'scope'));
        const isScoped = (node: Node | undefined) => Node.isPropertyAccessExpression(node) &&
          common(node.getExpression()) === 'Scope' && ['REQUEST', 'TRANSIENT'].includes(node.getName());
        const implClass = classValue(implementation);
        const injectable = implClass?.getDecorators().find(decorator =>
          common(decorator.getCallExpression()?.getExpression()) === 'Injectable');
        const classScope = value(prop(value(injectable?.getArguments()[0]), 'scope'));
        if (scope && !isScoped(scope) && scope.getText() !== 'Scope.DEFAULT' ||
            classScope && !isScoped(classScope) && classScope.getText() !== 'Scope.DEFAULT') {
          model.issue('global enhancer scope unresolved', node);
        }
        if (!implementation) {
          model.issue(`${name} implementation unresolved`, node);
          continue;
        }
        const via = [name, ...implementation === produced ? ['useFactory'] : []];
        const instance = value(implementation);
        const bindings = Node.isObjectLiteralExpression(instance) && !opaqueObject(instance)
          ? [model.add({ ...model.site(node), kind, scope: 'module', name: Node.isObjectLiteralExpression(implementation) ? name : implementation.getText(), via })]
          : model.bind([implementation], kind, 'module', node, via, {}, false);
        if (kind === 'filter') {
          for (const id of bindings) model.notes.add(`# global filter: ${model.layers[id].name} (error path)`);
        } else (isScoped(scope) || !scope && isScoped(classScope) ? scoped : globals)[kind].push(...bindings);
      } else if (!classValue(provider)) model.issue('provider unresolved', node);
    }
    for (const dependency of imports(prop(metadata, 'imports'))) visit(dependency, instance);
    for (const dependency of dynamicImports) visit(dependency, instance, true);
  };
  if (root) visit(root);
  return { modules, middleware, paths, globals, scoped };
}
