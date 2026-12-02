import { relative } from 'node:path';
import { Node, type ClassDeclaration, type Project } from 'ts-morph';
import { BACKEND_INDEX_REVISION } from '../../../../mcp/Index';
import type { BackendEndpoint, BackendIndex, BackendIssue } from '../BackendTypes';
import { joinPath, matchPath } from '../PathMatch';
import { nestApplication } from './NestApplication';
import { NestModel, type Enhancer } from './NestModel';
import { nestModules } from './NestModules';
import { nestMiddleware, routeInfo, type RouteMeta } from './NestMiddleware';
import { nestCompanionIssues, nestVersion } from './NestVersion';
import { common, definition, elements, imported, literal, opaqueObject, prop, value } from './NestSyntax';

const verbs: Record<string, string> = {
  Get: 'GET', Post: 'POST', Put: 'PUT', Delete: 'DELETE', Patch: 'PATCH', Options: 'OPTIONS',
  Head: 'HEAD', Search: 'SEARCH', All: '*', Sse: 'GET'
};
const nonPipeParams = new Set(['Request', 'Req', 'Response', 'Res', 'Next', 'Headers', 'Session', 'Ip', 'HostParam']);
const pipeParams = new Set(['Body', 'Query', 'Param', 'UploadedFile', 'UploadedFiles']);
const kinds = ['guard', 'interceptor'] as const;
const complexPath = (path: string) => /[()+?*{}\[\]]/.test(path);

export function analyzeNest(root: string, project: Project): BackendIndex {
  const files = project.getSourceFiles().filter(file => {
    const name = relative(root, file.getFilePath());
    return !file.isDeclarationFile() && !name.startsWith('..') && !/(?:^|[\\/])node_modules[\\/]|\.(?:spec|test)\.[cm]?tsx?$/.test(name);
  });
  const model = new NestModel(node => ({ file: relative(root, node.getSourceFile().getFilePath()).split('\\').join('/'), line: node.getStartLineNumber() }));
  const version = nestVersion(root);
  const verified = version.verified;
  const nest7 = version.profile === 'nest7';
  const packageSite = { file: 'package.json', line: 1 };
  if (!verified) model.issue(version.value
    ? `semantics not verified for @nestjs/core ${/^\D*(\d+)/.exec(version.value)?.[1] ?? version.value}`
    : '@nestjs/core version unknown', packageSite);
  if (!verified && !version.value) model.issue('HTTP adapter semantics unresolved', packageSite);
  for (const reason of nestCompanionIssues(root, version)) model.issue(reason, packageSite);
  const app = nestApplication(root, files, model);
  const modules = nestModules(app.root, model);
  const endpoints: BackendEndpoint[] = [];
  const methods = new Map<number, { local: Record<Enhancer, number[]>; parameterPipes: number[]; pipeableArgs: number }>();
  const classes = new Map<number, Record<Enhancer, number[]>>();
  const controllerRoutes = new Map<ClassDeclaration, BackendEndpoint[]>();
  const routeMeta = new Map<number, RouteMeta>();
  if (nest7 && app.excludes.length) model.issue('global prefix exclusions require a newer Nest major', app.prefixSite!);
  if (nest7 && app.versioning) model.issue('versioning requires a newer Nest major', app.versioning);
  // Before Nest 10 the prefix exclusion is matched against the versioned path,
  // so `exclude: ['health']` misses `v1/health`. That is not modelled.
  const major = Number(/^\D*(\d+)/.exec(version.value ?? '')?.[1] ?? NaN);
  if (!nest7 && major < 10 && app.excludes.length && app.versioning) {
    model.issue('prefix exclusion with versioning not verified for this version', app.prefixSite!);
  }
  const prefixExcludes = app.excludes.flatMap(node => {
    const info = routeInfo(node);
    if (!info || complexPath(info.path)) {
      model.issue('prefix exclusion unresolved', node);
      return [];
    }
    return nest7 ? [] : [info];
  });
  const paths = (node: Node | undefined, fallback: string, ids: number[]) => {
    if (!node) return [fallback];
    const resolved = value(node);
    const entries = Node.isArrayLiteralExpression(resolved) ?
      elements(resolved.getElements(), entry => model.issue('route path spread unresolved', entry, ids)) : [node];
    return entries.map(entry => {
      const path = literal(entry);
      if (path === undefined) model.issue('route path unresolved', entry, ids);
      return path ?? '<?>';
    });
  };

  for (const { type, controllers } of modules.modules) {
    for (const controller of controllers) {
      const deco = controller.getDecorators().find(d => common(d.getCallExpression()?.getExpression()) === 'Controller');
      if (!deco) {
        model.issue('controller decorator unresolved', controller);
        continue;
      }
      const controllerStart = endpoints.length;
      const options = value(deco.getArguments()[0]);
      const meta = Node.isObjectLiteralExpression(options) ? options : undefined;
      const controllerPaths = paths(meta ? prop(meta, 'path') : options, '', []);
      const controllerIssues = model.issues.filter(issue => issue.endpoints?.length === 0);
      const controllerVersion = prop(meta, 'version');
      if (controllerVersion && !app.versioning && !nest7) model.issue('controller versioning unresolved', controllerVersion);
      const classConcern = controller.getExtends() ? 'inherited controller routes unresolved' :
        prop(meta, 'host') ? 'host-scoped controller' : meta && opaqueObject(meta) ? 'controller metadata unresolved' : undefined;
      if (classConcern) model.issue(classConcern, controller);
      const ownRoutes: BackendEndpoint[] = [];
      for (const method of controller.getInstanceMethods()) {
        const methodStart = endpoints.length;
        const methodIssuesStart = model.issues.length;
        const decorators = method.getDecorators();
        const methodVersion = decorators.find(d => common(d.getCallExpression()?.getExpression()) === 'Version')?.getArguments()[0];
        const routeDecorators = decorators.filter(decorator => {
          const name = common(decorator.getCallExpression()?.getExpression());
          return name && verbs[name];
        });
        // TypeScript invokes the outermost route decorator last. Nest stores
        // one path and request method per handler.
        for (const decorator of routeDecorators.slice(0, 1)) {
          const verb = verbs[common(decorator.getCallExpression()?.getExpression())!];
          const methodPaths = paths(decorator.getArguments()[0], '', []);
          let versions = [''];
          // Nest 9 maps controller middleware with the handler's own version
          // only. From 10 it uses the same version as the router.
          const middlewareVersioned = !/^\D*9\./.test(version.value ?? '') || !!methodVersion;
          const versionNode = methodVersion ?? controllerVersion ?? app.defaultVersion;
          if (!nest7 && app.uriVersioning && versionNode) {
            const resolved = value(versionNode);
            const entries = Node.isArrayLiteralExpression(resolved) ? resolved.getElements() : [versionNode];
            versions = entries.map(node => {
              if (common(node) === 'VERSION_NEUTRAL') return '';
              const version = literal(node);
              if (version !== undefined) return app.versionPrefix + version;
              model.issue('route version unresolved', node, []);
              return '<?>';
            });
          }
          for (const controllerPath of controllerPaths) for (const methodPath of methodPaths) for (const uriVersion of versions) {
            const rawPath = joinPath(modules.paths.get(type) ?? '', controllerPath, methodPath);
            const versionPath = joinPath(uriVersion, rawPath);
            const matchingExcludes = prefixExcludes.filter(info => info.method === '*' || info.method === verb);
            const excluded = matchingExcludes.some(info => matchPath(info.path, rawPath, false, true));
            if (!excluded && matchingExcludes.some(info => matchPath(rawPath, info.path, false, true))) {
              model.issue('prefix exclusion depends on request path', decorator, [endpoints.length]);
            }
            const endpoint = {
              id: endpoints.length, method: verb, path: joinPath(excluded ? '' : app.prefix, versionPath), rawPath,
              handler: { ...model.site(method.getNameNode()), name: `${controller.getName()}.${method.getName()}` },
              site: model.site(decorator), chain: []
            };
            routeMeta.set(endpoint.id, { prefixExcluded: excluded, uriVersion, middlewareVersion: middlewareVersioned ? uriVersion : '' });
            ownRoutes.push(endpoint);
            endpoints.push(endpoint);
            if (complexPath(rawPath)) model.issue('path match uncertain', decorator, [endpoint.id]);
          }
        }
        const own = endpoints.slice(methodStart);
        const ids = own.map(endpoint => endpoint.id);
        for (const issue of model.issues.slice(methodIssuesStart)) if (issue.endpoints?.length === 0) issue.endpoints = ids;
        if (!own.length) continue;
        const local = model.decorators(method, 'method', ids);
        // TypeScript applies parameter decorators from the last parameter to the
        // first, so Nest stores and resolves arguments in that order.
        const parameterPipes: number[][] = [];
        let pipeableArgs = 0;
        for (const parameter of method.getParameters()) {
          const routeDecorators = parameter.getDecorators().filter(decorator =>
            !imported(decorator.getCallExpression()?.getExpression() ?? decorator.getExpression(), '@nestjs/swagger'));
          if (routeDecorators.length > 1) {
            model.issue('stacked parameter decorators unresolved', parameter, ids);
            continue;
          }
          const [decorator] = routeDecorators;
          if (!decorator) continue;
          const call = decorator.getCallExpression();
          const callee = call?.getExpression();
          const name = common(callee);
          const decl = definition(callee);
          const init = Node.isVariableDeclaration(decl) ? value(decl.getInitializer()) : undefined;
          const custom = Node.isCallExpression(init) && common(init.getExpression()) === 'createParamDecorator';
          if (call && name && nonPipeParams.has(name)) continue;
          const pipeable = name && (pipeParams.has(name) || name === 'RawBody' && !nest7);
          if (!call || !custom && !pipeable) {
            model.issue('parameter decorator unresolved', decorator, ids);
            continue;
          }
          pipeableArgs++;

          if (custom && init.getArguments().length > 1) {
            model.issue('custom parameter decorator enhancers unresolved', decorator, ids);
          }
          const args = call.getArguments();
          // UploadedFiles passes undefined as the data slot, followed by all caller arguments.
          const first = name === 'UploadedFiles' ? undefined : value(args[0]);
          const nil = !first || Node.isNullLiteral(first) || first.getText() === 'undefined';
          const pipeType = custom && first ? definition(Node.isNewExpression(first) ? first.getExpression() : first) : undefined;
          const customPipe = Node.isClassDeclaration(pipeType) && !!pipeType.getInstanceMethod('transform');
          const hasData = nil || Node.isStringLiteral(first) || Node.isNoSubstitutionTemplateLiteral(first) ||
            custom && (Node.isNumericLiteral(first) || Node.isTrueLiteral(first) || Node.isFalseLiteral(first) ||
              Node.isArrayLiteralExpression(first) || Node.isObjectLiteralExpression(first) && !opaqueObject(first) && !prop(first, 'transform'));
          const builtinPipe = !custom && (Node.isNewExpression(first) || Node.isCallExpression(first) ||
            Node.isClassDeclaration(definition(first)));
          if (!hasData && !customPipe && !builtinPipe) {
            model.issue('parameter data or pipe unresolved', decorator, ids);
            continue;
          }
          parameterPipes.unshift(model.bind(hasData && name !== 'UploadedFiles' ? args.slice(1) : args, 'pipe', 'param', decorator,
            [`@${decorator.getName()} ${parameter.getName()}`], { ids }, false));
        }
        for (const endpoint of own) methods.set(endpoint.id, { local, parameterPipes: parameterPipes.flat(), pipeableArgs });
      }
      const ids = endpoints.slice(controllerStart).map(endpoint => endpoint.id);
      for (const issue of controllerIssues) if (!issue.endpoints?.length) issue.endpoints = ids;
      const enhancements = model.decorators(controller, 'controller', ids);
      for (const route of ownRoutes) classes.set(route.id, enhancements);
      controllerRoutes.set(controller, [...controllerRoutes.get(controller) ?? [], ...ownRoutes]);
    }
  }
  const middlewareBindings = nestMiddleware(modules.modules, controllerRoutes, routeMeta, prefixExcludes, app, version, model);
  for (const endpoint of endpoints) {
    const method = methods.get(endpoint.id)!;
    const controller = classes.get(endpoint.id)!;
    const routePipes = method.pipeableArgs
      ? [...modules.globals.pipe, ...app.globals.pipe, ...modules.scoped.pipe, ...controller.pipe, ...method.local.pipe]
      : [];
    if (method.pipeableArgs > 1 && (routePipes.length || method.parameterPipes.length)) {
      endpoint.notes = ['# pipes: route-level pipes are listed once and run for each pipeable argument. Argument pipelines can interleave.'];
    }
    const mounted = [
      ...app.mounted.flatMap(mount => {
        if (!mount.path || !endpoint.path.includes('<?>') && matchPath(mount.path, endpoint.path, true, true)) return mount.ids;
        if (endpoint.path.includes('<?>') || matchPath(endpoint.path, mount.path, true, true)) {
          const layer = model.layers[mount.ids[0]];
          if (layer) model.issue('app.use mount depends on request path', layer, [endpoint.id]);
        }
        return [];
      }),
    ];
    const rest = [
      ...kinds.flatMap(kind => [...modules.globals[kind], ...app.globals[kind], ...modules.scoped[kind],
        ...controller[kind], ...method.local[kind]]),
      ...routePipes,
      ...method.parameterPipes
    ];
    endpoint.chain = [...mounted, ...middlewareBindings.forEndpoint(endpoint), ...rest];
    // A HEAD request reaches a GET handler, but method-bound middleware and
    // exclusions can differ. Its issues use a separate id.
    if (endpoint.method === 'GET') {
      const headId = -1 - endpoint.id;
      const issues = model.issues.length;
      const chain = [...mounted, ...middlewareBindings.forEndpoint(endpoint, 'HEAD', [headId]), ...rest];
      // Drop HEAD issues that the GET request already reports.
      const key = (issue: BackendIssue) => JSON.stringify([issue.reason, issue.file, issue.line]);
      const shared = new Set(model.issues.slice(0, issues).filter(issue => issue.endpoints?.includes(endpoint.id)).map(key));
      const own = model.issues.splice(issues).filter(issue => !shared.has(key(issue)));
      model.issues.push(...own);
      if (own.length || JSON.stringify(chain) !== JSON.stringify(endpoint.chain)) endpoint.head = { id: headId, chain };
    }
  }
  return { framework: 'nestjs', revision: BACKEND_INDEX_REVISION, version,
    layers: model.layers, endpoints, issues: model.issues, notes: [...model.notes] };

}
