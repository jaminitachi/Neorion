import { Node, SyntaxKind, type CallExpression, type ClassDeclaration } from 'ts-morph';
import type { BackendEndpoint, BackendIndex } from '../BackendTypes';
import { joinPath, matchPath } from '../PathMatch';
import type { NestApplication } from './NestApplication';
import type { MiddlewareModule } from './NestModules';
import { classValue, NestModel } from './NestModel';
import { common, conditional, definition, elements, functionScope, listRead, literal, member, opaqueObject, prop, unmutated, value } from './NestSyntax';

// `string` routes use the default request method, which Nest registers with
// `use`. `object` routes carry a RequestMethod. `controller` routes come from a
// controller class and keep the endpoint they were read from.
type Route = { path: string; method: string; kind?: 'string' | 'object' | 'controller'; endpoint?: BackendEndpoint };
export type RouteMeta = { prefixExcluded: boolean; uriVersion: string; middlewareVersion: string };
type Target = { pattern: string; prefix: boolean };
const requestMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', '*', 'OPTIONS', 'HEAD', 'SEARCH'];

export function routeInfo(node: Node): Route | undefined {
  const path = literal(node);
  if (path !== undefined) return { path: joinPath(path), method: '*', kind: 'string' };
  const resolved = value(node);
  if (!resolved || opaqueObject(resolved) || prop(resolved, 'version')) return;
  const infoPath = literal(prop(resolved, 'path'));
  const method = value(prop(resolved, 'method'));
  const verb = Node.isPropertyAccessExpression(method) && common(method.getExpression()) === 'RequestMethod' ?
    method.getName() === 'ALL' ? '*' : method.getName() :
    Node.isNumericLiteral(method) ? requestMethods[method.getLiteralValue()] : undefined;
  if (infoPath !== undefined && verb) return { path: joinPath(infoPath), method: verb, kind: 'object' };
}

type Registration = {
  module: MiddlewareModule; mayWait: boolean; args: Node[]; applySite: Node; routes: { route: Route; node: Node }[]; excludes: Route[];
  uncertainExclude: boolean; cond: boolean;
};

const wildcard = (path: string) => /[+*?()[\]{}]/.test(path);
const simpleWildcard = (path: string) => /^(?:\/(?:[\w.:-]+))*\/\*$/.test(path);

const wildcardRoot = (path: string) => path === '/*' || path === '/(.*)';
const literalPath = (path: string) => !/[:+*?()[\]{}]|<\?>/.test(path);
const parameter = (segment: string) => /^(?::\w+|\{\w+\}|\[\w+\])$/.test(segment);
// Whether a mount and a route template can match the same request only through
// a parameter on one side facing a literal on the other. Such an overlap
// depends on the parameter value and is not modelled.
const parameterOverlap = (target: Target, path: string) => {
  let mount = joinPath(target.pattern).slice(1).split('/');
  const route = joinPath(path).slice(1).split('/');
  const prefix = target.prefix || simpleWildcard(target.pattern);
  if (simpleWildcard(target.pattern)) mount = mount.slice(0, -1);
  if (mount.some(segment => wildcard(segment) && !parameter(segment)) || route.some(segment => wildcard(segment) && !parameter(segment))) return false;
  if (prefix ? mount.length > route.length : mount.length !== route.length) return false;
  let through = false;
  for (let i = 0; i < mount.length; i++) {
    const [a, b] = [mount[i], route[i]];
    if (parameter(a) || parameter(b)) through ||= parameter(a) !== parameter(b);
    else if (a.toLowerCase() !== b.toLowerCase()) return false;
  }
  return through;
};

// Nest 11.1.29 scanner.calculateModulesDistance uses TopologyTree: visit imports
// depth first, moving a previously linked subtree under a deeper parent if acyclic.
function moduleDistances(modules: MiddlewareModule[], major: number, topology: boolean, model: NestModel) {
  const distances = new Map<MiddlewareModule, number>();
  // In 7.6.18 scanner.calculateModulesDistance seeds its stack with the root
  // and immediately skips it. Every middleware configuration keeps distance 0.
  if (major === 7 || !modules.length) return distances;
  const root = modules[0];
  if (major === 11 && !topology) {
    // 11.0.x revisits shared imports along each acyclic path. Bound the work for
    // graphs with many overlapping paths and report a partial if it runs out.
    const path = new Set<MiddlewareModule>();
    let budget = modules.reduce((sum, module) => sum + module.imports.size, 1) * 8;
    const visit = (module: MiddlewareModule, depth: number) => {
      if (path.has(module) || budget-- <= 0) return;
      path.add(module);
      for (const child of module.imports) {
        if (depth > (distances.get(child) ?? 0)) distances.set(child, depth);
        visit(child, depth + 1);
      }
      path.delete(module);
    };
    visit(root, 1);
    if (budget < 0) model.issue('middleware module distance unresolved', root.type);
    return distances;
  }
  if (!topology) {
    // Nest 8–10 scanner.calculateModulesDistance visits each module's children once,
    // but still updates a previously visited child's distance at each incoming edge.
    const seen = new Set<MiddlewareModule>();
    const visit = (module: MiddlewareModule, depth: number) => {
      if (seen.has(module)) return;
      seen.add(module);
      for (const child of module.imports) {
        if (major === 8 || depth > (distances.get(child) ?? 0)) distances.set(child, depth);
        visit(child, depth + 1);
      }
    };
    visit(root, 1);
    return distances;
  }
  const parents = new Map<MiddlewareModule, MiddlewareModule | undefined>([[root, undefined]]);
  const ancestors = (module: MiddlewareModule) => {
    const chain: MiddlewareModule[] = [];
    for (let next: MiddlewareModule | undefined = module; next; next = parents.get(next)) chain.push(next);
    return chain;
  };
  const visit = (module: MiddlewareModule, depth: number) => {
    for (const child of module.imports) {
      if (!parents.has(child)) {
        parents.set(child, module);
        visit(child, depth + 1);
      } else if (!ancestors(module).includes(child) && ancestors(child).length < depth) {
        parents.set(child, module);
      }
    }
  };
  visit(root, 1);
  for (const module of modules) distances.set(module, ancestors(module).length);
  return distances;
}

// injector/container.js setModule/addDynamicModules inserts dynamic metadata imports
// concurrently before scanner.scanForModules walks the static and dynamic imports.
function moduleRegistrationOrder(root: MiddlewareModule) {
  const rank = new Map<MiddlewareModule, number>();
  const scanned = new Set<MiddlewareModule>();
  const visit = (module: MiddlewareModule) => {
    if (scanned.has(module)) return;
    scanned.add(module);
    const queue = [module];
    for (const entry of queue) {
      if (rank.has(entry)) continue;
      rank.set(entry, rank.size);
      for (const dependency of entry.dynamicImports ?? []) queue.push(dependency);
    }
    for (const dependency of module.imports) visit(dependency);
  };
  visit(root);
  return rank;
}

export function nestMiddleware(modules: MiddlewareModule[], controllers: Map<ClassDeclaration, BackendEndpoint[]>,
                               routeMeta: Map<number, RouteMeta>, prefixExcludes: Route[],
                               app: NestApplication, version: BackendIndex['version'], model: NestModel) {
  const registrations: Registration[] = [];
  const profile = version.profile ?? 'nest11';
  const nest7 = profile === 'nest7';
  // Controller routes are registered in declaration order, and Express stops
  // at the first route that matches.
  const earlier = new Map<number, BackendEndpoint[]>();
  for (const routes of controllers.values()) routes.forEach((route, index) => earlier.set(route.id, routes.slice(0, index)));
  const shadowed = (endpoint: BackendEndpoint, pattern: string) => literalPath(pattern) &&
    (earlier.get(endpoint.id) ?? []).some(sibling => (sibling.method === endpoint.method || sibling.method === '*') &&
      literalPath(sibling.path) && matchPath(sibling.path, pattern, false, true) && matchPath(pattern, sibling.path, false, true));
  const major = Number(/^\D*(\d+)/.exec(version.value ?? '')?.[1] ?? Infinity);
  const prefixExcluded = (path: string, method: string) => prefixExcludes.some(info =>
    (info.method === '*' || info.method === method) && matchPath(info.path, path, false, true));
  // The paths Nest registers for a forRoutes entry, and whether Express
  // matches them as a prefix (`use`) or exactly (a method router or `all`).
  const targets = (route: Route): Target[] => {
    const prefix = app.prefix;
    if (route.kind === 'controller' && !nest7) {
      const meta = route.endpoint && routeMeta.get(route.endpoint.id);
      const uriVersion = profile === 'nest8' ? '' : meta?.middlewareVersion ?? '';
      return [{ pattern: joinPath(meta?.prefixExcluded ? '' : prefix, uriVersion, route.path), prefix: false }];
    }
    if (nest7) {
      // Nest 7 registers `prefix*` for a bare wildcard, which also matches the
      // prefix itself.
      return [...wildcardRoot(route.path) && prefix ? [{ pattern: joinPath(prefix), prefix: false }] : [],
        { pattern: joinPath(prefix, route.path), prefix: route.method === '*' }];
    }
    const use = route.kind === 'string';
    if (wildcardRoot(route.path)) {
      if (profile === 'nest8' || !prefix) return [{ pattern: '/*', prefix: use }];
      // Nest 10 and later also register `prefix$`. Express 4 reads `$` as the
      // end of the path, while Express 5 matches it literally. Nest 9.4 has no
      // `prefix$` entry. Every prefix exclusion is a separate mount.
      const mounts = [...major === 10 ? [{ pattern: joinPath(prefix), prefix: false }] : [], { pattern: joinPath(prefix, '*'), prefix: use },
        ...prefixExcludes.map(info => ({ pattern: info.path, prefix: use }))];
      // From Nest 10, a root path among the mounts replaces all of them with a
      // single `/` mount (a method router matches `/` exactly).
      return major >= 10 && mounts.some(target => joinPath(target.pattern) === '/') ? [{ pattern: '/', prefix: use }] : mounts;
    }
    return [{ pattern: joinPath(prefixExcluded(route.path, route.method) ? '' : prefix, route.path), prefix: use }];
  };
  // From Nest 10, forRoutes() drops a route whose path a parameterized route of
  // the same method in the same call matches. Nest 10 builds those regexes with
  // the `g` flag, so a successful test moves `lastIndex` for the next route.
  const removeOverlapped = <T extends { route: Route }>(routes: T[]) => {
    if (profile === 'nest7' || profile === 'nest8' || major < 10) return routes;
    const method = (route: Route) => route.kind === 'string' ? '-1' : route.method;
    const withRegex = routes.filter(({ route }) => route.path.includes(':')).map(({ route }) => ({
      method: method(route), path: route.path,
      regex: new RegExp('^(' + route.path.replace(/(:[^/]*)/g, '([^/]*)') + ')$', major === 10 ? 'g' : '')
    }));
    return routes.filter(({ route }) => {
      const path = route.path.replace(/\/$/, '');
      return !withRegex.find(item => method(route) === item.method && path !== item.path && item.regex.test(path));
    });
  };
  // The full path a consumer exclude entry is compared with.
  const excludePattern = (route: Route) => {
    if (profile === 'nest7' || profile === 'nest8') return route.path;
    if (route.kind === 'controller') return targets(route)[0].pattern;
    if (wildcardRoot(route.path)) return route.path;
    return joinPath(prefixExcluded(route.path, route.method) ? '' : app.prefix, route.path);
  };
  for (const module of modules) {
    const { type } = module;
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
    // return or throw statements that leave configure() itself.
    const exits = body.getDescendants().filter(node => (Node.isReturnStatement(node) || Node.isThrowStatement(node)) &&
      node.getFirstAncestor(parent => parent === body || functionScope(parent)) === body);
    // A receiver call evaluates before the call that uses its result.
    const calls = body.getDescendantsOfKind(SyntaxKind.CallExpression).sort((a, b) => a.getEnd() - b.getEnd());
    const mayWait = configure.isAsync() && body.getDescendantsOfKind(SyntaxKind.AwaitExpression).some(node =>
      node.getFirstAncestor(parent => functionScope(parent)) === configure) ||
      exits.some(exit => Node.isReturnStatement(exit) && !!exit.getExpression());
    const read = (node: Node, allowClass: boolean, unresolved: (node: Node) => void): Route[] => {
      const info = routeInfo(node);
      if (info) return [info];
      const type = classValue(node);
      const routes = type && allowClass ? controllers.get(type) : undefined;
      if (routes?.length) return routes.map(route => ({ path: route.rawPath, method: route.method, kind: 'controller' as const, endpoint: route }));
      unresolved(node);
      return [];
    };
    // A const containing an array can still be mutated. Fold its value only when its
    // references are other array reads or arguments to the consumer being analyzed.
    const stableArgs = (call: CallExpression, unknown: (node: Node) => void) => call.getArguments().filter(node => {
      const argument = Node.isSpreadElement(node) ? node.getExpression() : node;
      if (!Node.isArrayLiteralExpression(value(argument)) || unmutated(argument, reference => {
        const spread = reference.getParent();
        const use = Node.isSpreadElement(spread) ? spread.getParent() : spread;
        const access = Node.isCallExpression(use) ? member(use.getExpression()) : undefined;
        return listRead(reference) || !!access && ['apply', 'exclude', 'forRoutes'].includes(access.getName()) &&
          rootedInConsumer(access.getExpression());
      })) return true;
      unknown(node);
      return false;
    });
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
      // An exit from configure() before the registration skips it on some runs.
      const cond = conditional(call, body) || conditional(previous, body) || !!exclude && conditional(exclude, body) ||
        exits.some(exit => exit.getStart() < call.getStart());
      if (cond) model.issue('conditional middleware registration', call);
      const unknownRoute = (node: Node) => model.issue('middleware forRoutes unresolved', node);
      const routes = removeOverlapped(elements(stableArgs(call, unknownRoute), unknownRoute)
        .flatMap(node => read(node, true, unknownRoute).map(route => ({ route, node }))));
      let uncertainExclude = false;
      const unknownExclude = (node: Node) => {
        uncertainExclude = true;
        model.issue('middleware exclude unresolved', node);
      };
      const excludes = elements(exclude ? stableArgs(exclude, unknownExclude) : [], unknownExclude).flatMap(node => read(node, true, unknownExclude));
      const unknownBinding = (node: Node) => model.issue('middleware binding unresolved', node);
      const args = elements(stableArgs(previous, unknownBinding), unknownBinding, true);
      registrations.push({ module, mayWait, args, applySite: access.getNameNode(), routes, excludes, uncertainExclude, cond });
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
  // From Nest 11, middleware of @Global() modules registers before that of other modules, which register by import
  // distance (core middleware/middleware-module.js registerMiddleware, 11.1.29:78-93 and 12.6.3; global modules get
  // distance MAX_VALUE, injector/container.js:106). This shipped in 11.0.5; earlier versions sort every module by
  // distance alone. Only a known version at or after 11.0.5 gets the global-first order.
  // A range is read by its lower bound, with missing parts as 0 (`~11.1` is 11.1.0).
  const [, vMinor = '0', vPatch = '0'] = /^\D*\d+(?:\.(\d+))?(?:\.(\d+))?/.exec(version.value ?? '') ?? [];
  const globalFirst = Number.isFinite(major) && (major > 11 || major === 11 && (Number(vMinor) > 0 || Number(vPatch) >= 5));
  const distances = new Set(registrations.map(registration => registration.module)).size > 1
    ? moduleDistances(modules, major, major > 11 || major === 11 && Number(vMinor) > 0, model) : undefined;
  const order = (module: MiddlewareModule) => major >= 11 && module.global === true
    ? globalFirst ? -1 : Number.MAX_VALUE : distances?.get(module) ?? 0;
  // registerMiddleware sorts stably. loadConfiguration inserts after awaiting configure(),
  // so synchronous configure methods at the same distance retain discovery order.
  if (distances) {
    const rank = moduleRegistrationOrder(modules[0]);
    registrations.sort((a, b) => order(a.module) - order(b.module) || rank.get(a.module)! - rank.get(b.module)!);
  }
  return {
    // `request` is the HTTP method of the request. A HEAD request reaches a GET
    // handler, but middleware registered for GET runs on it only in Nest 7
    // (Express routing) and from Nest 11. Exclusions compare the request method
    // exactly in every version.
    forEndpoint(endpoint: BackendEndpoint, request = endpoint.method, ids = [endpoint.id]) {
      const result: number[] = [];
      const matchingModules = new Map<MiddlewareModule, boolean>();
      const prefix = app.prefix;
      const methodMatches = (route: Route) => endpoint.method === '*' || route.method === '*' || route.method === request ||
        request === 'HEAD' && route.method === 'GET' && (nest7 || profile === 'nest11');
      const excludeMethodMatches = (route: Route) => endpoint.method === '*' || route.method === '*' || route.method === request;
      for (const registration of registrations) {
        for (let { route, node } of registration.routes) {
          if (!methodMatches(route)) continue;
          // Nest 11 converts `x/*` to `x/{*path}`. Express 5 then matches
          // `x/{*name}` and `x/*name` like Express 4 matches `x/*`, except
          // that `*name` needs at least one segment, so a bare `*name` does
          // not run on `/`.
          const splat = profile === 'nest11' && /^\/\*\w+$/.test(route.path);
          if (profile === 'nest11') route = { ...route, path: route.path.replace(/\/(?:\*\w+|\{\*\w+\})$/, '/*') };
          if (wildcard(route.path) && !simpleWildcard(route.path)) {
            model.issue('path match uncertain in middleware forRoutes', node, ids);
            continue;
          }
          if (endpoint.rawPath.includes('<?>')) {
            model.issue('path match uncertain in middleware forRoutes', node, ids);
            continue;
          }
          const path = endpoint.path;
          if (splat && !prefix && joinPath(path) === '/') continue;
          const candidates = targets(route);
          // Excluding `/` from the prefix changes where a method-bound wildcard
          // mounts between versions.
          if (wildcardRoot(route.path) && prefix && route.kind !== 'string' &&
              prefixExcludes.some(info => joinPath(info.path) === '/')) {
            model.issue('middleware mount uncertain with root prefix exclusion', node, ids);
          }
          // `x/*` does not match `x` itself, but a request for `x/` reaches the
          // same handler. Such a mount cannot decide the endpoint.
          const edge = (target: Target) => simpleWildcard(target.pattern) && target.pattern !== '/*' &&
            joinPath(path) === joinPath(target.pattern.slice(0, -1));
          // Express `use('/')` runs on every path.
          const mounted = (target: Target) => target.prefix && joinPath(target.pattern) === '/' ||
            matchPath(target.pattern, path, target.prefix, true);
          // Each mount that matches runs the middleware once.
          const runs = path.includes('<?>')
            ? matchPath(route.path, endpoint.rawPath, route.method === '*', true) ? 1 : 0
            : candidates.filter(target => !edge(target) && mounted(target)).length;
          // A string or object path that overlaps the route through a parameter
          // segment without matching it exactly is not verified.
          if (route.kind !== 'controller' && !path.includes('<?>') &&
              candidates.some(target => !edge(target) && !mounted(target) && parameterOverlap(target, path))) {
            model.issue('middleware path overlap with route parameter not verified', node, ids);
            if (!runs) continue;
          }
          if (!runs) {
            if (path.includes('<?>') || candidates.some(edge) || candidates.some(target => matchPath(path, target.pattern, false, true) &&
                !shadowed(endpoint, target.pattern))) {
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
            if (!excludeMethodMatches(route)) return false;
            if (wildcard(route.path) && (!nest7 || !simpleWildcard(route.path))) {
              exclusionUncertain = true;
              model.issue('path match uncertain in middleware exclude', registration.applySite, ids);
              return false;
            }
            const pattern = excludePattern(route);
            if (path.includes('<?>') || !matchPath(pattern, path, false, true) &&
                matchPath(path, pattern, false, true) && !shadowed(endpoint, pattern)) {
              exclusionUncertain = true;
              model.issue('path match uncertain in middleware exclude', registration.applySite, ids);
            }
            const hit = !!matchPath(pattern, path, false, true);
            if (hit && endpoint.method === '*' && route.method !== '*') {
              exclusionUncertain = true;
              model.issue('middleware binding depends on request method', registration.applySite, ids);
              return false;
            }
            return hit;
          });
          if (excluded || exclusionUncertain) continue;
          const site = model.site(node);
          const prefixSite = app.prefixSite && model.site(app.prefixSite);
          matchingModules.set(registration.module, registration.mayWait);
          const mounts = Array.from({ length: runs }, () => model.bind(registration.args, 'middleware', 'module',
            registration.applySite, [`forRoutes ${node.getText()} at ${site.file}:${site.line}`,
              ...prefixSite ? [`prefix ${JSON.stringify(prefix)} at ${prefixSite.file}:${prefixSite.line}`] : []],
            { ids, conditional: registration.cond, library: registration.module.library }, false));
          // Nest registers each middleware of apply() on every mount before the
          // next middleware, so a path under two mounts runs A, A, B, B. Only a
          // single mount is reported as complete.
          if (runs > 1) model.issue('middleware mount order uncertain', registration.applySite, ids);
          mounts[0].forEach((_, index) => mounts.forEach(layers => { if (index < layers.length) result.push(layers[index]); }));
        }
      }
      const waitsAtDistance = new Map<number, boolean>();
      for (const [module, mayWait] of matchingModules) {
        const distance = order(module);
        if (matchingModules.size > 1 && (!Number.isFinite(major) || module.global === undefined ||
            waitsAtDistance.has(distance) && (mayWait || waitsAtDistance.get(distance)))) {
          model.issue('middleware order across modules uncertain', endpoint.site, ids);
          break;
        }
        waitsAtDistance.set(distance, mayWait);
      }
      return result;
    }
  };
}
