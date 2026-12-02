import { dirname } from 'node:path';
import { Node, SyntaxKind, type ClassDeclaration } from 'ts-morph';
import { classValue, NestModel, type Enhancer } from './NestModel';
import { array, common, core, definition, imported, literal, opaqueObject, prop, value } from './NestSyntax';
import { joinPath } from '../PathMatch';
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
  return { specifier, from: dirname(root.getSourceFile().getFilePath()) };
}

function fieldName(field: Node) {
  const name = Node.isPropertyAssignment(field) || Node.isShorthandPropertyAssignment(field) ? field.getNameNode() : undefined;
  return Node.isStringLiteral(name) || Node.isNoSubstitutionTemplateLiteral(name) ? name.getLiteralText() :
    Node.isIdentifier(name) ? name.getText() : undefined;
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

  // A module from an installed package whose JavaScript cannot bind HTTP layers adds none.
  // Modules passed through its dynamic-module options are still registered by Nest.
  const installedInert = (resolved: Node | undefined) => {
    const pkg = packageModule(resolved);
    if (!pkg || !inertPackage(pkg.from, pkg.specifier, model.packageInputs)) return false;
    if (Node.isCallExpression(resolved)) {
      for (const argument of resolved.getArguments()) {
        const options = value(argument);
        // Options can carry providers (APP_GUARD, extraProviders, useFactory/useClass ...) the
        // package registers verbatim, so only plain data and visited imports are accepted.
        if (!Node.isObjectLiteralExpression(options) || opaqueObject(options) || options.getProperties().some(field =>
          fieldName(field) !== 'imports' && !plainData(fieldValue(options, field)))) {
          model.issue('module options unresolved', argument);
          continue;
        }
        for (const dependency of array(prop(options, 'imports'), node => model.issue('module imports unresolved', node))) visit(dependency);
      }
    }
    return true;
  };

  const visit = (entry: Node): void => {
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
      if (installedInert(resolved)) return;
      model.issue('module import unresolved', entry);
      return;
    }
    if (type.getSourceFile().isDeclarationFile() && installedInert(resolved)) return;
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
