import { Node, SyntaxKind, type CallExpression, type ClassDeclaration } from 'ts-morph';
import type { BackendEndpoint, BackendIndex } from '../BackendTypes';
import { joinPath, matchPath } from '../PathMatch';
import type { NestApplication } from './NestApplication';
import { classValue, NestModel } from './NestModel';
import { common, conditional, definition, elements, literal, member, opaqueObject, prop, value } from './NestSyntax';

type Route = { path: string; method: string };
const requestMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', '*', 'OPTIONS', 'HEAD', 'SEARCH'];

export function routeInfo(node: Node): Route | undefined {
  const path = literal(node);
  if (path !== undefined) return { path: joinPath(path), method: '*' };
  const resolved = value(node);
  if (!resolved || opaqueObject(resolved)) return;
  const infoPath = literal(prop(resolved, 'path'));
  const method = value(prop(resolved, 'method'));
  const verb = Node.isPropertyAccessExpression(method) && common(method.getExpression()) === 'RequestMethod' ?
    method.getName() === 'ALL' ? '*' : method.getName() :
    Node.isNumericLiteral(method) ? requestMethods[method.getLiteralValue()] : undefined;
  if (infoPath !== undefined && verb) return { path: joinPath(infoPath), method: verb };
}

type Registration = {
  module: ClassDeclaration; apply: CallExpression; applySite: Node; routes: { route: Route; node: Node }[]; excludes: Route[];
  uncertainExclude: boolean; cond: boolean;
};

const wildcard = (path: string) => /[+*?()[\]{}]/.test(path);
const simpleWildcard = (path: string) => /^(?:\/(?:[\w.:-]+))*\/\*$/.test(path);

export function nestMiddleware(modules: { type: ClassDeclaration }[], controllers: Map<ClassDeclaration, BackendEndpoint[]>,
                               app: NestApplication, version: BackendIndex['version'], model: NestModel) {
  const registrations: Registration[] = [];
  for (const { type } of modules) {
    const configure = type.getInstanceMethod('configure');
    if (!configure) {
      const property = type.getInstanceProperty('configure');
      if (property) model.issue('middleware configure property unresolved', property);
      continue;
    }
    const consumer = configure.getParameters()[0];
    const body = configure.getBody();
    if (!consumer || !body) {
      model.issue('middleware configure body unresolved', configure);
      continue;
    }
    const recognized = new Set<CallExpression>();
    const receiver = (node: Node) => definition(value(node)) === consumer;
    const consumerResults = new Set<CallExpression>();
    const rootedInConsumer = (node: Node, seen = new Set<Node>()): boolean => {
      const resolved = value(node);
      if (receiver(node)) return true;
      if (!Node.isCallExpression(resolved) || seen.has(resolved)) return false;
      seen.add(resolved);
      const access = resolved.getExpression();
      return (Node.isPropertyAccessExpression(access) || Node.isElementAccessExpression(access)) &&
        rootedInConsumer(access.getExpression(), seen);
    };
    // A receiver call evaluates before the call that uses its result.
    const calls = body.getDescendantsOfKind(SyntaxKind.CallExpression).sort((a, b) => a.getEnd() - b.getEnd());
    const read = (node: Node, allowClass: boolean, unresolved: (node: Node) => void): Route[] => {
      const info = routeInfo(node);
      if (info) return [info];
      const type = classValue(node);
      const routes = type && allowClass ? controllers.get(type) : undefined;
      if (routes?.length) return routes.map(route => ({
        path: version.verified ? route.rawPath : app.prefix && route.path.startsWith(joinPath(app.prefix) + '/') ?
          route.path.slice(joinPath(app.prefix).length) : route.path,
        method: route.method
      }));
      unresolved(node);
      return [];
    };
    for (const call of calls) {
      const terminal = member(call.getExpression());
      if (terminal?.getName() !== 'forRoutes') continue;
      let previous = value(terminal.getExpression());
      if (!Node.isCallExpression(previous)) continue;
      let access = member(previous.getExpression());
      let exclude: CallExpression | undefined;
      if (access?.getName() === 'exclude') {
        exclude = previous;
        previous = value(access.getExpression());
        if (!Node.isCallExpression(previous)) continue;
        access = member(previous.getExpression());
      }
      if (!access || access.getName() !== 'apply') continue;
      const input = value(access.getExpression());
      if (!receiver(access.getExpression()) && !(Node.isCallExpression(input) && consumerResults.has(input))) continue;
      consumerResults.add(call);
      recognized.add(previous);
      recognized.add(call);
      if (exclude) recognized.add(exclude);
      const cond = conditional(call, body) || conditional(previous, body) || !!exclude && conditional(exclude, body);
      if (cond) model.issue('conditional middleware registration', call);
      const unknownRoute = (node: Node) => model.issue('middleware forRoutes unresolved', node);
      const routes = elements(call.getArguments(), unknownRoute)
        .flatMap(node => read(node, true, unknownRoute).map(route => ({ route, node })));
      let uncertainExclude = false;
      const unknownExclude = (node: Node) => {
        uncertainExclude = true;
        model.issue('middleware exclude unresolved', node);
      };
      const excludes = elements(exclude?.getArguments() ?? [], unknownExclude).flatMap(node => read(node, true, unknownExclude));
      registrations.push({ module: type, apply: previous, applySite: access.getNameNode(), routes, excludes, uncertainExclude, cond });
    }
    for (const call of calls) {
      if (recognized.has(call)) continue;
      const access = call.getExpression();
      if ((Node.isPropertyAccessExpression(access) || Node.isElementAccessExpression(access)) &&
          rootedInConsumer(access.getExpression()) || call.getArguments().some(arg => rootedInConsumer(arg))) {
        model.issue('middleware consumer call unresolved', Node.isPropertyAccessExpression(access) ? access.getNameNode() : call);
      }
    }
  }
  return {
    forEndpoint(endpoint: BackendEndpoint) {
      const result: number[] = [];
      const matchingModules = new Set<ClassDeclaration>();
      const ids = [endpoint.id];
      const prefix = app.prefix === '<?>' ? '<?>': app.prefix;
      const methodMatches = (route: Route) => endpoint.method === '*' || route.method === '*' || route.method === endpoint.method ||
        endpoint.method === 'HEAD' && route.method === 'GET';
      for (const registration of registrations) {
        for (const { route, node } of registration.routes) {
          if (!methodMatches(route)) continue;
          if (wildcard(route.path) && (!version.verified || !simpleWildcard(route.path))) {
            model.issue('path match uncertain in middleware forRoutes', node, ids);
            continue;
          }
          if (endpoint.rawPath.includes('<?>')) {
            model.issue('path match uncertain in middleware forRoutes', node, ids);
            continue;
          }
          const pattern = joinPath(prefix, route.path);
          const path = endpoint.path;
          // Express registers ALL middleware via use(), so it matches path prefixes.
          const matched = path.includes('<?>')
            ? matchPath(route.path, endpoint.rawPath, route.method === '*', true)
            : matchPath(pattern, path, route.method === '*', true);
          if (simpleWildcard(route.path) && route.path !== '/*' &&
              joinPath(path) === joinPath(prefix, route.path.slice(0, -1))) {
            model.issue('path match uncertain in middleware forRoutes', node, ids);
            continue;
          }
          if (!matched) {
            if (path.includes('<?>') || matchPath(path, pattern, false, true)) {
              model.issue('path match uncertain in middleware forRoutes', node, ids);
            }
            continue;
          }
          if (endpoint.method === '*' && route.method !== '*') {
            model.issue('middleware binding depends on request method', node, ids);
            continue;
          }
          if (registration.uncertainExclude) continue;
          let exclusionUncertain = false;
          const excluded = registration.excludes.some(route => {
            if (!methodMatches(route)) return false;
            if (wildcard(route.path) && (!version.verified || !simpleWildcard(route.path))) {
              exclusionUncertain = true;
              model.issue('path match uncertain in middleware exclude', registration.applySite, ids);
              return false;
            }
            const path = version.verified ? endpoint.path : endpoint.rawPath;
            if (path.includes('<?>') || !matchPath(route.path, path, false, true) &&
                matchPath(path, route.path, false, true)) {
              exclusionUncertain = true;
              model.issue('path match uncertain in middleware exclude', registration.applySite, ids);
            }
            return matchPath(route.path, path, false, true);
          });
          if (excluded || exclusionUncertain) continue;
          const site = model.site(node);
          const prefixSite = app.prefixSite && model.site(app.prefixSite);
          matchingModules.add(registration.module);
          result.push(...model.bind(registration.apply.getArguments(), 'middleware', 'module',
            registration.applySite, [`forRoutes ${node.getText()} at ${site.file}:${site.line}`,
              ...prefixSite ? [`prefix ${JSON.stringify(prefix)} at ${prefixSite.file}:${prefixSite.line}`] : []],
            { ids, conditional: registration.cond }));
        }
      }
      if (matchingModules.size > 1) model.issue('middleware order across modules uncertain', endpoint.site, ids);
      return result;
    }
  };
}
