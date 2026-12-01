import { Node, type ClassDeclaration } from 'ts-morph';
import { classValue, NestModel, type Enhancer } from './NestModel';
import { array, common, core, definition, imported, literal, opaqueObject, prop, value } from './NestSyntax';
import { joinPath } from '../PathMatch';

const providerKinds: Record<string, Enhancer> = { APP_GUARD: 'guard', APP_INTERCEPTOR: 'interceptor', APP_PIPE: 'pipe' };
const inertDynamicModules: Record<string, string[]> = { '@nestjs/typeorm': ['TypeOrmModule'], '@nestjs/mongoose': ['MongooseModule'],
  '@nestjs/config': ['ConfigModule'] };

export function nestModules(root: Node | undefined, model: NestModel) {
  const modules: { type: ClassDeclaration; controllers: ClassDeclaration[] }[] = [];
  const paths = new Map<ClassDeclaration, string>();
  const globals: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
  const scoped: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
  const visited = new Set<ClassDeclaration>();

  const routerPaths = (routes: Node | undefined, prefix = '') => {
    for (const node of array(routes, node => model.issue('RouterModule paths unresolved', node))) {
      const route = value(node);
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
      routerPaths(prop(route, 'children'), path);
    }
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
        const implementation = prop(provider, 'useClass') ?? prop(provider, 'useValue') ?? prop(provider, 'useExisting');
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
          .push(...model.bind([implementation], kind, 'module', node, [name], {}, false));
        else model.issue(`${name} implementation unresolved`, node);
      } else if (!classValue(provider)) model.issue('provider unresolved', node);
    }
    for (const dependency of array(prop(metadata, 'imports'), node => model.issue('module imports unresolved', node))) visit(dependency);
  };
  if (root) visit(root);
  return { modules, paths, globals, scoped };
}
