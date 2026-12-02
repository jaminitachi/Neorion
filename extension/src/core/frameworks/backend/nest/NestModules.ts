import { Node, type ClassDeclaration } from 'ts-morph';
import { classValue, NestModel, type Enhancer } from './NestModel';
import { array, common, core, definition, imported, literal, localFunction, opaqueObject, prop, returned, value,
  type FunctionNode } from './NestSyntax';
import { joinPath } from '../PathMatch';
import { envAssigned, staticModules, type EnvDefault } from './NestImports';

const providerKinds: Record<string, Enhancer> = { APP_GUARD: 'guard', APP_INTERCEPTOR: 'interceptor', APP_PIPE: 'pipe' };
const inertDynamicModules: Record<string, string[]> = { '@nestjs/typeorm': ['TypeOrmModule'], '@nestjs/mongoose': ['MongooseModule'],
  '@nestjs/config': ['ConfigModule'] };

export function nestModules(root: Node | undefined, model: NestModel, projectRoot: string) {
  const modules: { type: ClassDeclaration; controllers: ClassDeclaration[] }[] = [];
  const paths = new Map<ClassDeclaration, string>();
  const globals: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
  const scoped: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
  const visited = new Set<ClassDeclaration>();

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
      for (const { name, fallback, node: site } of defaults) {
        if (envAssigned(projectRoot, name)) model.issue(`module imports depend on ${name} set in a .env file`, site);
        else {
          const { file, line } = model.site(site);
          model.notes.add(`# assumed: process.env.${name} unset (default ${JSON.stringify(fallback)}) for module imports at ${file}:${line}`);
        }
      }
      return result;
    };
    const resolved = value(node);
    if (!Node.isArrayLiteralExpression(resolved)) return evaluated(node);
    return resolved.getElements().flatMap(element => Node.isSpreadElement(element) ? evaluated(element) : [element]);
  };

  const visit = (entry: Node) => {
    const resolved = value(entry);
    const type = classValue(resolved);
    if (!type) {
      if (Node.isCallExpression(resolved)) {
        const callee = resolved.getExpression();
        if (common(callee) === 'forwardRef') {
          const fn = resolved.getArguments()[0];
          const body = Node.isArrowFunction(fn) ? fn.getBody() : undefined;
          if (body && !Node.isBlock(body) && classValue(body)) return visit(body);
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
      model.issue('module import unresolved', entry);
      return;
    }
    if (visited.has(type)) return;
    visited.add(type);
    const decorator = type.getDecorators().find(decorator => common(decorator.getCallExpression()?.getExpression()) === 'Module');
    const metadata = value(decorator?.getArguments()[0]);
    if (!metadata || opaqueObject(metadata)) model.issue('module metadata unresolved', decorator ?? entry);
    if (type.getExtends()) model.issue('inherited module configuration unresolved', type);
    const controllers = array(prop(metadata, 'controllers'), node => model.issue('controllers unresolved', node)).flatMap(node => {
      const controller = classValue(node);
      if (!controller) model.issue('controller unresolved', node);
      return controller ? [controller] : [];
    });
    modules.push({ type, controllers });
    // Nest scans modules depth-first and scans each module's providers in declaration order.
    for (const node of array(prop(metadata, 'providers'), node => model.issue('providers unresolved', node))) {
      const provider = value(node);
      if (Node.isObjectLiteralExpression(provider)) {
        if (opaqueObject(provider)) model.issue('provider metadata unresolved', node);
        const token = value(prop(provider, 'provide'));
        const name = core(token) ?? literal(token);
        if (!name && token && !definition(token) && !Node.isNewExpression(token)) model.issue('provider token unresolved', token);
        const kind = name && providerKinds[name];
        if (name === 'APP_FILTER') model.notes.add('# not shown: exception filters (error path)');
        if (!kind) continue;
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
        if (implementation) (isScoped(scope) || !scope && isScoped(classScope) ? scoped : globals)[kind]
          .push(...model.bind([implementation], kind, 'module', node, [name, ...implementation === produced ? ['useFactory'] : []], {}, false));
        else model.issue(`${name} implementation unresolved`, node);
      } else if (!classValue(provider)) model.issue('provider unresolved', node);
    }
    for (const dependency of imports(prop(metadata, 'imports'))) visit(dependency);
  };
  if (root) visit(root);
  return { modules, paths, globals, scoped };
}
