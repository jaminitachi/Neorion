import { dirname } from 'node:path';
import { Node, SyntaxKind, ts, type ClassDeclaration, type ObjectLiteralExpression, type ReturnStatement } from 'ts-morph';
import { classValue, NestModel, type Enhancer } from './NestModel';
import { analysisCache, argumentsBound, array, bindArguments, callable, common, core, definition, envValue, functionScope, imported, listRead, literal, localFunction, opaqueObject, prop,
  returned, staticMethod, unmutated, value, withArguments, type Arguments, type FunctionNode } from './NestSyntax';
import { joinPath } from '../PathMatch';
import { cacheHit, cacheVariable, returnedModules, staticModules, type EnvDefault, type UndeterminedSpread } from './NestImports';
import { inertPackage, packageName } from './NestPackages';

const providerKinds: Record<string, Enhancer> = { APP_GUARD: 'guard', APP_INTERCEPTOR: 'interceptor', APP_PIPE: 'pipe' };
const enhancerTokens = new Set(['APP_GUARD', 'APP_INTERCEPTOR', 'APP_PIPE', 'APP_FILTER']);
// @nestjs/core modules that register no HTTP layer (DiscoveryModule provides DiscoveryService and MetadataScanner).
const inertCoreModules = new Set(['DiscoveryModule']);
const inertDynamicModules: Record<string, string[]> = { '@nestjs/typeorm': ['TypeOrmModule'], '@nestjs/mongoose': ['MongooseModule'],
  '@nestjs/config': ['ConfigModule'], '@nestjs/event-emitter': ['EventEmitterModule'], '@nestjs/schedule': ['ScheduleModule'],
  '@nestjs/bull': ['BullModule'], '@nestjs/bullmq': ['BullModule'] };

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
  return { specifier, from: dirname(file.getFilePath()) };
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

// A dynamic module object literal a static method returns, by field name, and the statement returning it.
type DynamicReturn = { site: ObjectLiteralExpression; fields: Map<string, Node>; statement?: ReturnStatement };

// The fields of a returned module literal, with spreads of const object literals that are only spread
// (`{ ...base, providers }`) merged in order, a later field replacing an earlier one. Undefined for any other member.
function moduleFields(object: ObjectLiteralExpression, depth = 0): Map<string, Node> | undefined {
  const fields = new Map<string, Node>();
  const set = (key: string, node: Node) => {
    fields.delete(key);
    fields.set(key, node);
  };
  for (const member of object.getProperties()) {
    if (Node.isSpreadAssignment(member)) {
      const base = value(member.getExpression());
      if (depth > 4 || !Node.isObjectLiteralExpression(base) ||
          !unmutated(member.getExpression(), reference => Node.isSpreadAssignment(reference.getParent()))) return;
      const inner = moduleFields(base, depth + 1);
      if (!inner) return;
      for (const [key, node] of inner) set(key, node);
    } else if ((Node.isPropertyAssignment(member) || Node.isShorthandPropertyAssignment(member)) &&
               !Node.isComputedPropertyName(member.getNameNode())) set(member.getName(), member);
    else return;
  }
  return fields;
}

// The unevaluated value of a returned dynamic module's field, and its value (`prop` resolves a const to its initializer).
function raw(result: DynamicReturn, key: string) {
  const member = result.fields.get(key);
  return Node.isPropertyAssignment(member) ? member.getInitializer() : member;
}
function field(result: DynamicReturn, key: string) {
  const member = result.fields.get(key);
  return member && fieldValue(member.getParent()!, member);
}

// The return statements of a function's own body (not of functions nested in it).
const ownReturns = (fn: Node, body: Node) => body.getDescendantsOfKind(SyntaxKind.ReturnStatement)
  .filter(statement => statement.getFirstAncestor(parent => functionScope(parent)) === fn);

// The argument a call passes to a project helper that returns that parameter as it received it
// (`return this.cacheModule(key, { module: X, ... })`, where cacheModule stores and returns `module`).
function passedThrough(node: Node | undefined) {
  const call = value(node);
  if (!Node.isCallExpression(call)) return;
  const fn = callable(call.getExpression());
  const body = fn?.getBody();
  if (!fn || !body || fn.isAsync() || !Node.isArrowFunction(fn) && fn.isGenerator()) return;
  const results = Node.isBlock(body) ? ownReturns(fn, body).map(statement => statement.getExpression()) : [body];
  const parameters = results.map(result => Node.isIdentifier(result) ? definition(result) : undefined);
  const index = fn.getParameters().findIndex(parameter => parameter === parameters[0]);
  const parameter = fn.getParameters()[index];
  if (index === -1 || parameter.isRestParameter() || parameters.some(entry => entry !== parameter) ||
      call.getArguments().slice(0, index + 1).some(arg => Node.isSpreadElement(arg))) return;
  const name = parameter.getNameNode();
  // The parameter is never reassigned (`module = { ...module }`).
  if (!Node.isIdentifier(name) || name.findReferencesAsNodes().some(reference => {
    const parent = reference.getParent();
    return Node.isBinaryExpression(parent) && parent.getLeft() === reference && parent.getOperatorToken().getKind() === SyntaxKind.EqualsToken;
  })) return;
  return call.getArguments()[index];
}

// The object literals a project class's own static method returns as a dynamic module of that class
// (`static async register() { ... return { module: AuthModule, providers }; }`, or `module: this`),
// and the method's parameters bound to the call's arguments. Undefined unless every return statement
// of the method is such a literal, and an object built in a variable is only returned. A literal passed
// through a helper that returns it (`return this.cacheModule(key, { ... })`) counts, and a cached module
// returned again (`if (cached) return cached;`) adds none. `pending` when the method is async and awaits,
// so the Promise a call returns is not yet settled when Nest awaits it. Read once per call in an analysis, unless a
// parameter is bound while it is read.
const dynamicModules = analysisCache<ReturnType<typeof readDynamicModule> | null>();
function ownDynamicModule(call: Node | undefined) {
  if (!Node.isCallExpression(call) || argumentsBound()) return readDynamicModule(call);
  if (!dynamicModules.map.has(call)) dynamicModules.map.set(call, readDynamicModule(call) ?? null);
  return dynamicModules.map.get(call) ?? undefined;
}
function readDynamicModule(call: Node | undefined) {
  if (!Node.isCallExpression(call)) return;
  const callee = call.getExpression();
  if (!Node.isPropertyAccessExpression(callee)) return;
  const type = classValue(callee.getExpression());
  if (!type || type.getSourceFile().isDeclarationFile() || /[\\/]node_modules[\\/]/.test(type.getSourceFile().getFilePath())) return;
  const method = staticMethod(type, callee.getName());
  const body = method?.getBody();
  if (!method || !Node.isBlock(body) || method.isGenerator()) return;
  const statements = ownReturns(method, body).filter(statement => !cacheHit(statement));
  if (!statements.length) return;
  const returns: DynamicReturn[] = [];
  for (const statement of statements) {
    const expression = passedThrough(statement.getExpression()) ?? statement.getExpression();
    const result = value(expression);
    const fields = Node.isObjectLiteralExpression(result) ? moduleFields(result) : undefined;
    if (!fields) return;
    if (!unmutated(expression, reference => Node.isReturnStatement(reference.getParent()) ||
        Node.isCallExpression(reference.getParent()) && passedThrough(reference.getParent()) === reference)) return;
    const entry = { site: result as ObjectLiteralExpression, fields, statement };
    const module = value(field(entry, 'module'));
    if (!Node.isThisExpression(module) && classValue(module) !== type) return;
    returns.push(entry);
  }
  const pending = method.isAsync() && [...body.getDescendantsOfKind(SyntaxKind.AwaitExpression),
    ...body.getDescendantsOfKind(SyntaxKind.ForOfStatement).filter(loop => loop.isAwaited())]
    .some(node => node.getFirstAncestor(parent => functionScope(parent)) === method);
  // A method that returns its cached module again builds one module per cache key: per class + method, or, when the
  // key reads the method's parameters (`${name}:${isMainImport}`), per argument list as well.
  const hit = ownReturns(method, body).map(cacheVariable).find(decl => decl);
  const reads = hit ? readsParameter(method, hit.getInitializer()!) : 'no';
  const keyed = reads === 'yes';
  // An argument is the same value only as the same literal or the same declaration (`options` in two files are two
  // values); any other argument expression counts as a value of its own.
  const argumentKey = (arg: Node) => {
    const text = literal(arg);
    if (text !== undefined || ['true', 'false', 'null', 'undefined'].includes(arg.getText())) return arg.getText();
    const decl = Node.isIdentifier(arg) ? definition(arg) : undefined;
    const site = decl ?? arg;
    return `${site.getSourceFile().getFilePath()}@${site.getStart()}`;
  };
  const cached = hit ? `${type.getSourceFile().getFilePath()}:${type.getName()}.${method.getName()}` +
    (keyed ? `(${call.getArguments().map(argumentKey).join(', ')})` : '') : undefined;
  return { type, returns, pending, cached, uncertainKey: reads === 'unknown',
    args: bindArguments(method as unknown as FunctionNode, call.getArguments()) };
}

// Whether an expression reads a parameter of `fn`, directly or through consts the function declares. `unknown` when
// it reads a destructured binding or a `let`/`var` of `fn` (`const { isMainImport } = options`, `key += ...`), which
// are not followed.
function readsParameter(fn: Node, node: Node, depth = 0): 'yes' | 'no' | 'unknown' {
  if (depth > 6) return 'unknown';
  let result: 'yes' | 'no' | 'unknown' = 'no';
  for (const identifier of [node, ...node.getDescendantsOfKind(SyntaxKind.Identifier)]) {
    const decl = Node.isIdentifier(identifier) ? definition(identifier) : undefined;
    if (!decl) continue;
    const inside = decl.getFirstAncestor(parent => functionScope(parent)) === fn;
    let answer: 'yes' | 'no' | 'unknown' = 'no';
    if (Node.isParameterDeclaration(decl)) answer = decl.getParent() === fn ? 'yes' : 'no';
    else if (Node.isBindingElement(decl)) answer = inside ? 'unknown' : 'no';
    else if (Node.isVariableDeclaration(decl) && inside) {
      const list = decl.getParent();
      const constant = Node.isVariableDeclarationList(list) && (list.getFlags() & ts.NodeFlags.Const) !== 0;
      const init = decl.getInitializer();
      answer = !constant ? 'unknown' : init ? readsParameter(fn, init, depth + 1) : 'no';
    }
    if (answer === 'yes') return 'yes';
    if (answer === 'unknown') result = 'unknown';
  }
  return result;
}

// The class `forwardRef(() => Module)` names; Nest unwraps it where it compiles the module (core injector/compiler.js extractMetadata).
function forwardRefTarget(node: Node | undefined) {
  if (!Node.isCallExpression(node) || common(node.getExpression()) !== 'forwardRef') return;
  const fn = node.getArguments()[0];
  const body = Node.isArrowFunction(fn) ? fn.getBody() : undefined;
  return body && !Node.isBlock(body) && classValue(body) ? body : undefined;
}

// A provider list that cannot register a global enhancer: classes and `{ provide: token, ... }`
// objects whose token is a class, a string other than an APP_* name, or a `Symbol(...)`.
function enhancerFree(node: Node | undefined) {
  if (!node) return true;
  let known = true;
  for (const entry of array(node, () => { known = false; })) {
    const provider = value(entry);
    if (classValue(provider)) continue;
    if (!Node.isObjectLiteralExpression(provider) || opaqueObject(provider)) return false;
    const token = value(prop(provider, 'provide'));
    const name = core(token) ?? literal(token);
    if (name !== undefined ? enhancerTokens.has(name) : !classValue(token) &&
        !(Node.isCallExpression(token) && token.getExpression().getText() === 'Symbol')) return false;
  }
  return known;
}

// Two expressions with the same text whose root names resolve to the same declaration.
function sameExpression(a: Node, b: Node) {
  const root = (node: Node | undefined): Node | undefined => {
    while (Node.isCallExpression(node) || Node.isPropertyAccessExpression(node)) node = node.getExpression();
    return definition(node) ?? node;
  };
  return a.getText() === b.getText() && root(a) === root(b);
}

export function nestModules(root: Node | undefined, model: NestModel) {
  // `runtime` lists controllers a dynamic module's returned metadata adds on some branches only.
  // `global` is undefined when a dynamic module return may set it (`{ module: X, global: ... }`).
  // `cond` when the module is imported under a guard that cannot be decided; `owner` names a module other than the root
  // in its layers; `distance` is Nest's import distance from the root (scanner.js calculateModulesDistance).
  const modules: { type: ClassDeclaration; controllers: ClassDeclaration[]; runtime?: Map<ClassDeclaration, Node>; global?: boolean; unordered?: boolean;
    cond?: boolean; owner?: string; via?: string[]; distance?: number; ambiguous?: boolean; enhancers: number[] }[] = [];
  // How each module class was imported: as the class itself or through a call of its own static method.
  const reached = new Map<ClassDeclaration, string>();
  const paths = new Map<ClassDeclaration, string>();
  const globals: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
  const scoped: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
  const visited = new Set<ClassDeclaration>();
  // Modules inserted ahead of their scan (see visitModule), each with the scan of its imports still to run.
  const unscanned = new Map<ClassDeclaration, () => void>();
  type ImportEdge = { type: ClassDeclaration; spreads: UndeterminedSpread[] };
  const edges = new Map<ClassDeclaration | undefined, ImportEdge[]>();
  const spreadStarts = new Map<UndeterminedSpread, number>();
  // The modules each module imports as Nest records them: its static @Module imports, then its dynamic ones
  // (scanner.js reflectImports).
  const importsOf = { static: new Map<ClassDeclaration, ClassDeclaration[]>(), dynamic: new Map<ClassDeclaration, ClassDeclaration[]>() };
  const conditional = new Set<ClassDeclaration>();
  // Nested inserts of settled dynamic modules still to run, level by level (see visitModule).
  const inserts: (() => void)[] = [];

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

  const assumeRunEnv = (key: string, { name, fallback, assignment, node }: EnvDefault) => {
    if (assignment) {
      const value = /^[\w.-]+$/.test(assignment.value) ? assignment.value : JSON.stringify(assignment.value);
      model.notes.add(`# assumes ${name}=${value} (${assignment.source}; env may override)`);
      model.issue(`${key} assume run environment`, node);
    } else {
      model.issue(`${key} assume process.env.${name} unset${fallback === undefined ? '' : ` (default ${JSON.stringify(fallback)})`}`, node);
    }
  };

  // Module imports, including spreads of local functions and awaited loaders that build the list (see NestImports).
  // `statement` returns the dynamic module literal `node` is the `imports` of: the lists it names are built by running
  // the method up to that return (see returnedModules).
  const imports = (node: Node | undefined, reason = 'module imports unresolved', statement?: ReturnStatement) => {
    if (!node) return [];
    // A spread of a loader's result is reported at the loader call.
    const unknown = (entry: Node) => {
      const target = value(Node.isSpreadElement(entry) ? entry.getExpression() : entry);
      model.issue(reason, Node.isCallExpression(target) ? target : entry);
    };
    const evaluated = (entry: Node) => {
      const defaults: EnvDefault[] = [];
      const result = staticModules(entry, unknown, defaults);
      for (const assumption of defaults) assumeRunEnv('module imports', assumption);
      return result;
    };
    if (statement) {
      const defaults: EnvDefault[] = [];
      const result = returnedModules(statement, node, unknown, defaults);
      for (const assumption of defaults) assumeRunEnv('module imports', assumption);
      if (result) return result;
    }
    // A named list goes through staticModules, which rejects lists mutated or aliased anywhere.
    if (!Node.isArrayLiteralExpression(node)) return evaluated(node);
    return node.getElements().flatMap(element => Node.isSpreadElement(element) ? evaluated(element) : [{ node: element }]);
  };

  // A module from an installed package whose JavaScript cannot bind HTTP layers adds none.
  const installedInert = (resolved: Node | undefined, follow: (entry: Node) => void) => {
    const pkg = packageModule(resolved);
    if (!pkg || !inertPackage(pkg.from, pkg.specifier, model.packageInputs)) return false;
    if (Node.isCallExpression(resolved)) {
      for (const argument of resolved.getArguments()) {
        const options = value(argument);
        // Options can carry providers (APP_GUARD, extraProviders, useFactory/useClass ...) or
        // modules (imports) the package may or may not register, conditionally or verbatim; only
        // plain data is accepted. Imports are still visited so their routes are shown.
        const object = Node.isObjectLiteralExpression(options) && !opaqueObject(options) ? options : undefined;
        if (object && object.getProperties().every(field => plainData(fieldValue(object, field)))) continue;
        model.issue('dynamic module options unresolved', argument);
        if (object) for (const dependency of array(prop(object, 'imports'), () => {})) follow(dependency);
      }
    }
    return true;
  };

  // `insert` only adds a module the project declares, leaving the scan of its imports for when the scan reaches it.
  // `dynamic` when the entry comes from a dynamic module's returned `imports`.
  const visit = (entry: Node, parent?: ClassDeclaration, spreads: UndeterminedSpread[] = [], insert = false, cond = false,
    dynamic = insert): void => {
    const follow = (entry: Node) => visit(entry, parent, spreads, false, cond, dynamic);
    const register = (type: ClassDeclaration, via: string, returns?: DynamicReturn[], args?: Arguments) => {
      const imports = edges.get(parent) ?? [];
      imports.push({ type, spreads });
      edges.set(parent, imports);
      if (parent) {
        const list = importsOf[dynamic ? 'dynamic' : 'static'].get(parent) ?? [];
        if (!list.includes(type)) list.push(type);
        importsOf[dynamic ? 'dynamic' : 'static'].set(parent, list);
      }
      for (const spread of spreads) if (!spreadStarts.has(spread)) spreadStarts.set(spread, modules.length);
      // A project module imported under a guard that cannot be decided may or may not exist at run time (and mutually
      // exclusive branches are both listed), so its layers are `cond` and the answer is partial.
      if (cond && !(parent && conditional.has(parent))) model.issue('module import conditional on runtime', entry);
      visitModule(type, entry, via, returns, args, insert, cond || !!parent && conditional.has(parent), parent);
    };
    const resolved = value(entry);
    if (inertCoreModules.has(core(resolved) ?? '')) return;
    const type = classValue(resolved);
    const target = forwardRefTarget(resolved);
    if (target) return visit(target, parent, spreads, insert, cond, dynamic);
    // A local helper's result (`getMainDBConnectionModule()`), and either branch of a conditional on the run environment.
    const helper = Node.isCallExpression(resolved) && !Node.isPropertyAccessExpression(resolved.getExpression()) ?
      returned(localFunction(resolved.getExpression())) : undefined;
    if (helper) return visit(helper, parent, spreads, insert, cond, dynamic);
    if (Node.isConditionalExpression(resolved)) {
      const test = envValue(resolved.getCondition(), (name, node, assignment) => assumeRunEnv('module imports', { name, node, assignment }));
      if (test) return visit(test.value ? resolved.getWhenTrue() : resolved.getWhenFalse(), parent, spreads, insert, cond, dynamic);
      for (const branch of [resolved.getWhenTrue(), resolved.getWhenFalse()]) visit(branch, parent, spreads, insert, true, dynamic);
      return;
    }
    if (insert) {
      const dynamic = type ? undefined : ownDynamicModule(resolved);
      if (dynamic?.uncertainKey) model.issue('dynamic module cache key unresolved', entry);
      if (dynamic) register(dynamic.type, dynamic.cached ?? `${resolved!.getSourceFile().getFilePath()}:${resolved!.getStart()}`, dynamic.returns, dynamic.args);
      else if (type && !type.getSourceFile().isDeclarationFile()) register(type, 'static');
      return;
    }
    if (!type) {
      if (Node.isCallExpression(resolved)) {
        const callee = resolved.getExpression();
        if (Node.isPropertyAccessExpression(callee)) {
          if (core(callee.getExpression()) === 'RouterModule' && callee.getName() === 'register') {
            const routes = resolved.getArguments()[0];
            if (routes) routerPaths(routes);
            else model.issue('RouterModule paths unresolved', resolved);
            return;
          }
          if (Object.entries(inertDynamicModules).some(([pkg, names]) =>
            names.includes(imported(callee.getExpression(), pkg) ?? '')) &&
            /^(?:forRoot|forFeature)(?:Async)?$/.test(callee.getName())) {
            // Options that list modules or providers (`forRootAsync({ imports: [CommonModule] })`) add them to the graph
            // where the package's module is scanned; that position is not modelled, so the answer is partial and the
            // listed modules are still visited so their routes are shown.
            for (const argument of resolved.getArguments()) {
              const options = value(argument);
              if (!Node.isObjectLiteralExpression(options) ||
                  !['imports', 'providers', 'extraProviders'].some(name => options.getProperty(name))) continue;
              model.issue('dynamic module options unresolved', argument);
              for (const dependency of array(prop(options, 'imports'), () => {})) follow(dependency);
            }
            return;
          }
        }
      }
      const dynamic = ownDynamicModule(resolved);
      // Each evaluated call returns a fresh object, and Nest 11's default by-reference module key gives each its own
      // instance (injector/opaque-key-factory/by-reference-module-opaque-key-factory, 11.1.29), so two calls with the
      // same text are still two instances; a call reached through one shared binding is one.
      if (dynamic?.uncertainKey) model.issue('dynamic module cache key unresolved', entry);
      if (dynamic) return register(dynamic.type, dynamic.cached ?? `${resolved!.getSourceFile().getFilePath()}:${resolved!.getStart()}`, dynamic.returns, dynamic.args);
      if (installedInert(resolved, follow)) return;
      model.issue('module import unresolved', entry);
      return;
    }
    if (type.getSourceFile().isDeclarationFile() && installedInert(resolved, follow)) return;
    register(type, 'static');
  };

  // Nest merges a dynamic module's returned metadata after the class's static @Module metadata
  // (core scanner.js reflectImports/reflectProviders/reflectControllers, 11.1.29:113-137), and awaits
  // a Promise of one (scanner.js:47, injector/compiler.js:12).
  const visitModule = (type: ClassDeclaration, entry: Node, via: string, returns?: DynamicReturn[], args?: Arguments, insert = false,
    cond = false, parent?: ClassDeclaration) => {
    // The class itself and each distinct dynamic module of it are separate module instances, each
    // registering the class's controllers and middleware.
    const previous = reached.get(type);
    if (previous !== undefined && previous !== via) model.issue('module imported as more than one module instance', entry);
    if (previous === undefined) reached.set(type, via);
    if (visited.has(type)) {
      const scan = !insert && unscanned.get(type);
      if (scan) {
        unscanned.delete(type);
        scan();
      }
      return;
    }
    visited.add(type);
    if (cond) conditional.add(type);
    const decorator = type.getDecorators().find(decorator => common(decorator.getCallExpression()?.getExpression()) === 'Module');
    const metadata = value(decorator?.getArguments()[0]);
    // A dynamic module's class needs no @Module metadata of its own.
    if (decorator || !returns ? !metadata || opaqueObject(metadata) : false) model.issue('module metadata unresolved', decorator ?? entry);
    if (type.getExtends() && !inheritsNothing(type)) model.issue('inherited module configuration unresolved', type);
    const owner = parent && type.getName();
    // An import a helper outside the importing module builds (`ModuleLoader.loadModules`) names where it is listed.
    const scope = entry.getFirstAncestor(node => functionScope(node));
    const site = model.site(entry);
    const loader = parent && scope && !scope.getAncestors().includes(parent) ? [`via loader ${site.file}:${site.line}`] : [];
    const assumed = (key: string) => (name: string, node: Node, assignment?: EnvDefault['assignment']) =>
      assumeRunEnv(key, { name, node, assignment });
    const controllers = array(prop(metadata, 'controllers'), node => model.issue('controllers unresolved', node), assumed('controllers')).flatMap(node => {
      const controller = classValue(node);
      if (!controller) model.issue('controller unresolved', node);
      return controller ? [controller] : [];
    });
    const runtime = new Map<ClassDeclaration, Node>();
    const dynamicImports: { node: Node; spreads?: UndeterminedSpread[]; cond?: boolean }[] = [];
    // The providers of a module's only returned literal, read like static metadata.
    let dynamicProviders: Node[] | undefined;
    // The method's parameters stand for the call's arguments while its returned fields are read.
    if (returns) withArguments(args, () => {
      const unresolved = (node: Node) => model.issue('dynamic module metadata depends on runtime', node);
      // Entries every return adds apply always; the others only on some branches.
      const controllerLists = returns.map(result => array(field(result, 'controllers'), unresolved, assumed('controllers')));
      for (const node of controllerLists.flat()) {
        const controller = classValue(node);
        if (!controller) {
          unresolved(node);
          continue;
        }
        if (controllers.includes(controller)) continue;
        controllers.push(controller);
        if (controllerLists.some(list => !list.some(other => classValue(other) === controller))) runtime.set(controller, node);
      }
      // Spreads of awaited loaders (`...(await Loader.loadModules(configs))`) are followed to the array they return.
      // Lists the method builds before it returns (`conditionalImports.push(await X.register(configs))`) are run.
      const executed = new Set<DynamicReturn>();
      const importLists = returns.map(result => {
        const node = raw(result, 'imports');
        const run = Node.isExpression(node) && result.statement ? imports(node, 'dynamic module imports unresolved', result.statement) : undefined;
        if (run) executed.add(result);
        return run ?? imports(field(result, 'imports'), 'dynamic module imports unresolved');
      });
      for (const entry of importLists.flat()) {
        // A conditional import can carry global enhancers and middleware for every route.
        if (importLists.some(list => !list.some(other => sameExpression(entry.node, other.node)))) unresolved(entry.node);
        dynamicImports.push(entry);
      }
      for (const result of returns) {
        // A named list is read as its initializer only: one pushed to or aliased anywhere is computed.
        for (const key of executed.has(result) ? ['controllers'] : ['controllers', 'imports']) {
          const node = raw(result, key);
          if (node && !unmutated(node, listRead)) unresolved(node);
        }
        const providers = raw(result, 'providers');
        const computed = providers && !unmutated(providers, listRead);
        if (returns.length === 1 && !computed) {
          dynamicProviders = array(field(result, 'providers'), node =>
            model.issue('dynamic module providers may register global enhancers', node), assumed('providers'));
        } else if (computed || !enhancerFree(field(result, 'providers'))) {
          model.issue('dynamic module providers may register global enhancers', result.site);
        }
      }
    });
    // `global: true` / `false` written on every return decides it like @Global(); any other value leaves it undecided.
    const globalFlags = (returns ?? []).map(result => result.fields.has('global') ? value(field(result, 'global'))?.getText() ?? '' : 'false');
    const global = type.getDecorators().some(decorator => common(decorator.getCallExpression()?.getExpression()) === 'Global') ||
      (globalFlags.every(flag => flag === 'true') && globalFlags.length ? true : globalFlags.every(flag => flag === 'false') ? false : undefined);
    const enhancers: number[] = [];
    modules.push({ type, controllers, global, enhancers, ...runtime.size ? { runtime } : {}, ...cond ? { cond } : {},
      ...owner ? { owner } : {}, ...loader.length ? { via: loader } : {} });
    // Nest scans modules depth-first and scans each module's providers in declaration order, the
    // providers of a dynamic module after the class's static ones (scanner.js reflectProviders).
    const providers = [...array(prop(metadata, 'providers'), node => model.issue('providers unresolved', node), assumed('providers')),
      ...dynamicProviders ?? []];
    const bindProvider = (node: Node) => {
      const provider = value(node);
      if (Node.isObjectLiteralExpression(provider)) {
        if (opaqueObject(provider)) model.issue('provider metadata unresolved', node);
        const token = value(prop(provider, 'provide'));
        const name = core(token) ?? literal(token);
        if (!name && token && !definition(token) && !Node.isNewExpression(token)) model.issue('provider token unresolved', token);
        const kind = name && providerKinds[name];
        if (name === 'APP_FILTER') model.notes.add('# not shown: exception filters (error path)');
        if (!kind) return;
        const factory = prop(provider, 'useFactory');
        // A factory provider is the instance its factory returns (Nest injector instantiateClass
        // calls `useFactory(...deps)`); `() => new X(...)` registers an X.
        const produced = factory && value(returned(localFunction(factory) ??
          (Node.isArrowFunction(value(factory)) || Node.isFunctionExpression(value(factory)) ? value(factory) as FunctionNode : undefined)));
        const implementation = prop(provider, 'useClass') ?? prop(provider, 'useValue') ?? prop(provider, 'useExisting') ??
          (Node.isNewExpression(produced) ? produced : undefined);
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
        if (implementation) {
          const ids = model.bind([implementation], kind, 'module', node, [name, ...implementation === produced ? ['useFactory'] : [], ...loader],
            { conditional: cond, owner }, false);
          (isScoped(scope) || !scope && isScoped(classScope) ? scoped : globals)[kind].push(...ids);
          enhancers.push(...ids);
        } else model.issue(`${name} implementation unresolved`, node);
      } else if (!classValue(provider)) model.issue('provider unresolved', node);
    };
    withArguments(args, () => providers.forEach(bindProvider));
    // Inserting a dynamic module inserts the modules its returned `imports` name right away, before the scan walks
    // the class's static imports and then those (core injector/container.js addDynamicMetadata, scanner.js
    // scanForModules, 11.1.29); Nest registers modules' global enhancers and middleware in insertion order. Nested,
    // those inserts interleave across siblings through Promise.all: settled entries (a class, an object, an awaited
    // `X.register()`) each take the same steps, so a level is inserted before the modules it imports (10.4.22-12.6.3;
    // the inserts below run from a queue). An un-awaited Promise settles later (injector/compiler.js compile awaits each
    // entry), so its order is left undecided. A `forwardRef` entry differs by version: 11.1.29 keys the wrapper and
    // the class apart (two instances), 11.2+ awaits its resolution (inserted after sync siblings), and 7-9 do not unwrap
    // it in compile at all.
    // A local helper's result and either branch of a conditional are read like `visit` follows them: an un-awaited
    // `getAuthModule()` returning `AuthModule.register()` is that pending Promise.
    const declared = (node: Node, depth = 0): 'pending' | 'settled' | undefined => {
      const resolved = value(node);
      const target = forwardRefTarget(resolved);
      const type = classValue(target ?? resolved);
      if (type) return type.getSourceFile().isDeclarationFile() ? undefined : target ? 'pending' : 'settled';
      let awaited: Node = node;
      while (Node.isParenthesizedExpression(awaited) || Node.isAsExpression(awaited) || Node.isNonNullExpression(awaited)) awaited = awaited.getExpression();
      const settle = (state: 'pending' | 'settled' | undefined) => state && (Node.isAwaitExpression(awaited) ? 'settled' : state);
      const helper = depth < 4 && Node.isCallExpression(resolved) && !Node.isPropertyAccessExpression(resolved.getExpression()) ?
        returned(localFunction(resolved.getExpression())) : undefined;
      if (helper) return settle(declared(helper, depth + 1));
      if (depth < 4 && Node.isConditionalExpression(resolved)) {
        const states = [resolved.getWhenTrue(), resolved.getWhenFalse()].map(branch => declared(branch, depth + 1));
        return settle(states.includes('pending') ? 'pending' : states.find(state => state));
      }
      const dynamic = ownDynamicModule(resolved);
      return settle(dynamic && (dynamic.pending ? 'pending' : 'settled'));
    };
    const inserted = dynamicImports.map(({ node }) => ({ node, state: declared(node) })).filter(({ state }) => state);
    const pending = inserted.find(({ node, state }) => state === 'pending' && (inserted.length > 1 || insert || forwardRefTarget(value(node))));
    const insertImports = () => {
      for (const { node, spreads, cond: branch } of dynamicImports) visit(node, type, spreads ?? [], true, branch || cond);
    };
    if (pending) model.issue('dynamic module import order unresolved', pending.node);
    else if (!insert) {
      insertImports();
      while (inserts.length) inserts.shift()!();
    } else if (inserted.length) inserts.push(insertImports);
    const scan = () => {
      for (const { node, spreads, cond: branch } of imports(prop(metadata, 'imports'))) visit(node, type, spreads, false, branch || cond);
      for (const { node, spreads, cond: branch } of dynamicImports) visit(node, type, spreads ?? [], false, branch || cond, true);
    };
    if (insert) unscanned.set(type, scan);
    else scan();
  };
  if (root) visit(root);
  // A branch can pull a shared module ahead of its position on another import path.
  // Find the first such module in the union's traversal and downgrade its suffix.
  let unorderedFrom = modules.length;
  for (const [spread, start] of spreadStarts) {
    const walk = (pending: ImportEdge[], skipSpread: boolean, seen = new Set<ClassDeclaration>()) => {
      while (pending.length) {
        const edge = pending.pop()!;
        if (seen.has(edge.type) || skipSpread && edge.spreads.includes(spread)) continue;
        seen.add(edge.type);
        for (const child of edges.get(edge.type) ?? []) pending.push(child);
      }
      return seen;
    };
    const outside = walk([...(edges.get(undefined) ?? [])], true);
    const inside = walk([...edges.values()].flat().filter(edge => edge.spreads.includes(spread)), false,
      new Set(modules.slice(0, start).map(module => module.type)));
    const first = modules.findIndex(({ type }, index) => index >= start && inside.has(type) && outside.has(type));
    if (first === -1) continue;
    model.issue(`order depends on undetermined process.env.${spread.name}`, spread.node);
    unorderedFrom = Math.min(unorderedFrom, first);
  }
  for (const module of modules.slice(unorderedFrom)) {
    module.unordered = true;
    for (const id of module.enhancers) {
      const layer = model.layers[id];
      if (!layer.flags?.includes('unordered')) layer.flags = [...layer.flags ?? [], 'unordered'];
    }
  }
  // Nest's import distance: a depth-first walk from the root that visits each module once, giving each import the
  // largest depth it is reached at (core scanner.js calculateModulesDistance, 10.4.22 and 11.1.29). The root stays 0.
  const distances = new Map<ClassDeclaration, number>();
  const walked = new Set<ClassDeclaration>();
  const walk = (type: ClassDeclaration, distance: number) => {
    if (walked.has(type)) return;
    walked.add(type);
    for (const imported of [...importsOf.static.get(type) ?? [], ...importsOf.dynamic.get(type) ?? []]) {
      if (distance > (distances.get(imported) ?? 0)) distances.set(imported, distance);
      walk(imported, distance + 1);
    }
  };
  if (modules[0]) {
    distances.set(modules[0].type, 0);
    walk(modules[0].type, 1);
  }
  // Versions compute the distance differently where a module is reached along more than one import path: 10.4.22 keeps
  // the largest depth its walk meets, 11.1's TopologyTree moves a module only when the new path is at least two levels
  // deeper, and older versions overwrite or skip nested imports. A module whose every ancestor is imported once (no
  // second importer, no cycle) has the same distance in all of them; any other distance is `ambiguous`.
  const importers = new Map<ClassDeclaration, Set<ClassDeclaration>>();
  for (const kind of [importsOf.static, importsOf.dynamic]) {
    for (const [parent, children] of kind) {
      for (const child of children) importers.set(child, (importers.get(child) ?? new Set()).add(parent));
    }
  }
  const single = new Map<ClassDeclaration, boolean>();
  const singlePath = (type: ClassDeclaration): boolean => {
    if (single.has(type)) return single.get(type)!;
    single.set(type, false);
    const from = [...importers.get(type) ?? []];
    const result = type === modules[0]?.type ? from.length === 0 : from.length === 1 && singlePath(from[0]);
    single.set(type, result);
    return result;
  };
  for (const module of modules) {
    module.distance = distances.get(module.type);
    if (!singlePath(module.type)) module.ambiguous = true;
  }
  return { modules, paths, globals, scoped };
}

// A class whose project base classes add no module metadata or middleware: no decorators and no `configure`.
function inheritsNothing(type: ClassDeclaration) {
  for (let base = type.getBaseClass(), depth = 0; depth < 8; base = base.getBaseClass(), depth++) {
    if (!base) return !type.getExtends() || depth > 0;
    if (base.getSourceFile().isDeclarationFile() || /[\\/]node_modules[\\/]/.test(base.getSourceFile().getFilePath()) ||
        base.getDecorators().length || base.getInstanceMember('configure')) return false;
  }
  return false;
}
