import { Node, SyntaxKind, type CallExpression, type SourceFile } from 'ts-morph';
import type { BackendEndpoint } from '../BackendTypes';
import { joinPath, matchPath } from '../PathMatch';
import { NestModel } from './NestModel';
import { bindArguments, conditional, definition, functionScope, literal, localFunction, member, substitute, value } from './NestSyntax';

type Registration = { call: CallExpression; path?: string; target?: CallExpression; ids?: number[]; order: number };
const scope = (node: Node) => node.getAncestors().find(functionScope) ?? node.getSourceFile();
const verbs = /^(get|post|put|delete|patch|options|head|all|search)$/;
const simplePath = (node: Node | undefined) => {
  const path = literal(node);
  return path !== undefined && !/[+*?()[\]{}]/.test(path) ? path : undefined;
};
export const requiredPackage = (node: Node | undefined) => {
  const call = value(node);
  return Node.isCallExpression(call) && call.getExpression().getText() === 'require' ? literal(call.getArguments()[0]) : undefined;
};
const functionValue = (node: Node | undefined) => {
  const resolved = value(node);
  return Node.isArrowFunction(resolved) || Node.isFunctionExpression(resolved) ? resolved : localFunction(resolved);
};

export function expressMounts(calls: CallExpression[], files: SourceFile[], model: NestModel,
    factory?: CallExpression, instance?: Node) {
  const registrations = new Map<CallExpression, Registration[]>();
  const routes: { app: CallExpression; route: Registration; endpoint: BackendEndpoint }[] = [];
  const visited = new Set<CallExpression>();
  const active = new Set<Node>();
  let beforeFactory = 0;
  let server: CallExpression | undefined;
  let factoryReached = false;
  let order = 0;
  const pending: (() => void)[] = [];
  let bindings = new Map<Node, Node[] | undefined>();
  const resolve = (node: Node | undefined, depth = 0): CallExpression | undefined => {
    if (depth >= 12) return;
    const call = value(node);
    const bound = Node.isIdentifier(call) ? definition(call) : undefined;
    if (bound && bindings.has(bound)) return resolve(bindings.get(bound)?.[0], depth + 1);
    if (!Node.isCallExpression(call)) return;
    const callee = call.getExpression();
    const access = member(callee);
    const source = access?.getExpression() ?? callee;
    const importNode = source.getSymbol()?.getDeclarations()[0];
    if (requiredPackage(source) === 'express' && (!access || access.getName() === 'Router')) return call;
    if ((Node.isImportClause(importNode) || Node.isNamespaceImport(importNode) ||
        Node.isImportSpecifier(importNode)) &&
        (importNode.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue() === 'express') &&
        (!access || ['Router', 'default'].includes(access.getName()))) return call;
    if (call === factory) return server ?? (instance ? resolve(instance, depth + 1) : factory);
    if (access?.getName() === 'getInstance') {
      const adapter = value(access.getExpression());
      const getter = Node.isCallExpression(adapter) ? member(adapter.getExpression()) : undefined;
      if (getter?.getName() === 'getHttpAdapter') return resolve(getter.getExpression(), depth + 1);
    }
    if (access?.getName() === 'use') return resolve(access.getExpression(), depth + 1);
    if (callee.getText() === 'Promise.resolve') {
      return resolve(call.getArguments()[0], depth + 1);
    }
    const fn = functionValue(callee);
    const body = fn?.getBody();
    if (!fn || !body || scope(call) === fn) return;
    const result = Node.isBlock(body) ? body.getStatements().at(-1) : body;
    if (Node.isBlock(body) && (!Node.isReturnStatement(result) ||
        body.getDescendantsOfKind(SyntaxKind.ReturnStatement).some(entry => entry !== result && scope(entry) === fn))) return;
    const args = bindArguments(fn, substitute(call.getArguments(), bindings) ?? []);
    if (!args) return;
    for (const [key, arg] of args) bindings.set(key, arg);
    const target = resolve(Node.isReturnStatement(result) ? result.getExpression() : result, depth + 1);
    for (const key of args.keys()) bindings.delete(key);
    return target;
  };

  const byScope = new Map<Node, CallExpression[]>();
  for (const call of calls) {
    const owner = scope(call);
    if (!byScope.has(owner)) byScope.set(owner, []);
    byScope.get(owner)!.push(call);
  }
  const walk = (owner: Node, uncertain = false, split = false, resume = 0) => {
    if (active.has(owner) || active.size >= 12) return;
    active.add(owner);
    const list = (byScope.get(owner) ?? []).sort((a, b) => a.getEnd() - b.getEnd());
    const pause = split ? owner.getDescendantsOfKind(SyntaxKind.AwaitExpression).find(node => scope(node) === owner)?.getEnd() : undefined;
    for (const [i, call] of list.entries()) {
      if (i < resume) continue;
      if (pause !== undefined && call.getEnd() > pause) {
        const captured = new Map(bindings);
        pending.push(() => { bindings = captured; walk(owner, uncertain, false, i); });
        break;
      }
      const repeated = visited.has(call);
      visited.add(call);
      const access = member(call.getExpression());
      const name = access?.getName();
      const args = substitute(call.getArguments(), bindings) ?? call.getArguments();
      const guarded = uncertain || conditional(call, owner);
      if (call === factory) {
        beforeFactory = ++order;
        factoryReached = !guarded && !repeated;
        server = instance ? resolve(instance) : factory;
      }
      const receiver = access && (name === 'use' || !factory && verbs.test(name!)) && resolve(access.getExpression());
      // Nest's own use registrations are already modeled by NestApplication.
      if (receiver && value(access!.getExpression()) !== factory) {
        if (repeated) {
          model.issue('repeated Express registration execution unresolved', call);
        }
        const first = literal(args[0]);
        const targets = args.map(arg => resolve(arg));
        const hasPath = first !== undefined || args.length > 1 && !!targets[1] && !targets[0];
        const path = hasPath ? simplePath(args[0]) : '';
        if (!registrations.has(receiver)) registrations.set(receiver, []);
        if (guarded) model.issue('conditional Express registration', call);
        if (name === 'use') {
          for (let i = hasPath ? 1 : 0; i < args.length; i++) {
            const target = targets[i];
            const arg = value(args[i]);
            const pkg = Node.isCallExpression(arg) ? requiredPackage(arg.getExpression()) : undefined;
            const ids = target ? undefined : Node.isCallExpression(arg) && pkg && /^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(pkg) ?
              [model.add({ ...model.site(call), kind: 'middleware', scope: 'app', name: arg.getExpression().getText(),
                call: '(' + arg.getArguments().map(node => node.getText()).join(', ') + ')', via: ['app.use', 'library ' + pkg] })] :
              model.bind([args[i]], 'middleware', 'app', call, ['app.use']);
            if (path === undefined || !target && !ids?.length) model.issue('Express mount path or value unresolved', call);
            registrations.get(receiver)!.push({ call, path, target, ids, order: ++order });
          }
        } else if (first !== undefined || args.length > 1) {
          const handler = args.at(-1);
          const fn = functionValue(handler);
          const routePath = simplePath(args[0]) ?? '/<?>';
          const site = model.site(call);
          const endpoint = { id: routes.length, method: name === 'all' ? '*' : name!.toUpperCase(),
            path: joinPath(routePath), rawPath: joinPath(routePath), site,
            handler: { ...model.site(fn ?? handler ?? call), name: fn && Node.isFunctionDeclaration(fn) ?
              fn.getName() ?? '<handler>' : handler?.getText().split('\n')[0] ?? '<handler>' }, chain: [] };
          if (routePath.includes('<?>')) model.issue('Express route path unresolved', call, [endpoint.id]);
          const response = fn?.getParameters()[1];
          const body = fn?.getBody();
          const last = Node.isBlock(body) ? body.getStatements().at(-1) : body;
          const expr = Node.isReturnStatement(last) || Node.isExpressionStatement(last) ? last.getExpression() : last;
          const send = Node.isCallExpression(expr) ? member(expr.getExpression()) : undefined;
          const status = value(send?.getExpression());
          const statusCall = Node.isCallExpression(status) ? member(status.getExpression()) : undefined;
          const res = statusCall?.getName() === 'status' ? statusCall.getExpression() : send?.getExpression();
          const next = fn?.getParameters()[2]?.getNameNode();
          if (Node.isIdentifier(next) && next.findReferencesAsNodes().some(ref => ref !== next) || !send || !response || definition(res) !== response ||
              !/^(send|json|end|redirect|sendStatus)$/.test(send.getName())) model.issue('Express route fall-through unresolved', call, [endpoint.id]);
          const ids = model.bind(args.slice(1, -1), 'route-middleware', 'route', call, ['route'], { ids: [endpoint.id] });
          const route = { call, ids, order: ++order };
          registrations.get(receiver)!.push(route);
          routes.push({ app: receiver, route, endpoint });
        }
        continue;
      }
      const fn = functionValue(call.getExpression());
      const params = fn && bindArguments(fn, args);
      if (fn && params && !active.has(fn)) {
        for (const [param, arg] of params) bindings.set(param, arg);
        walk(fn, guarded, fn.isAsync() && !Node.isAwaitExpression(call.getParent()));
        for (const param of params.keys()) bindings.delete(param);
      } else if (!fn) {
        for (const arg of args) {
          const callback = functionValue(arg);
          if (!callback) continue;
          const params = name === 'then' && access && bindArguments(callback, [access.getExpression()]);
          if (params) for (const [param, arg] of params) bindings.set(param, arg);
          if (name === 'then') {
            const captured = new Map(bindings);
            pending.push(() => { bindings = captured; walk(callback, guarded); });
          } else walk(callback, true);
          if (params) for (const param of params.keys()) bindings.delete(param);
        }
      }
    }
    active.delete(owner);
  };

  const seen = new Set<SourceFile>();
  const project = new Set(files);
  const startup = (file: SourceFile) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const dep of file.getReferencedSourceFiles()) if (project.has(dep)) startup(dep);
    walk(file);
  };
  files.forEach(startup);
  for (let index = 0; index < pending.length && index < calls.length; index++) pending[index]();
  bindings.clear();
  for (const call of calls) {
    const access = member(call.getExpression());
    if (!visited.has(call) && access?.getName() === 'use' && resolve(access.getExpression()) &&
        call.getArguments().some(arg => resolve(arg) || !functionValue(arg))) {
      model.issue('Express mount execution unresolved', call);
    }
  }

  const layers = (app: CallExpression, stop: Registration | undefined, path: string, cutoff = Infinity) =>
    (registrations.get(app) ?? []).slice(0, stop ? registrations.get(app)!.indexOf(stop) : undefined).flatMap(entry => {
      if (!entry.ids || entry.path === undefined || entry.order >= cutoff) return [];
      if (!entry.path || entry.path === '/' || matchPath(entry.path, path, true, true)) return entry.ids;
      if (matchPath(path, entry.path, true, true)) model.issue('Express middleware depends on request path', entry.call);
      return [];
    });
  const parents = (app: CallExpression, path: string, seenApps = new Set<CallExpression>()): { path: string; ids: number[] }[] => {
    if (seenApps.has(app)) {
      model.issue('cyclic Express mount', app);
      return [{ path, ids: [] }];
    }
    const next = new Set(seenApps).add(app);
    const mounts = [...registrations].flatMap(([outer, entries]) => entries.filter(entry => entry.target === app)
      .flatMap(entry => {
        if (entry.path === undefined) return [{ path: joinPath('<?>', path), ids: [] }];
        const full = joinPath(entry.path, path);
        return parents(outer, full, next).map(parent => ({ path: parent.path, ids: [...parent.ids, ...layers(outer, entry, full)] }));
      }));
    return mounts.length ? mounts : [{ path, ids: [] }];
  };
  const extend = (endpoint: BackendEndpoint, app: CallExpression, route?: Registration) => {
    const own = layers(app, route, endpoint.path, route ? Infinity : beforeFactory);
    return parents(app, endpoint.path).map(({ path, ids }) => ({
      ...endpoint, path, rawPath: path, chain: [...ids, ...own, ...endpoint.chain],
      head: endpoint.head && { ...endpoint.head, chain: [...ids, ...own, ...endpoint.head.chain] }
    }));
  };
  server ??= factory && resolve(factory);
  if (factory && instance && (!server || !beforeFactory)) model.issue('pre-configured HTTP server unresolved', instance);
  if (server && (registrations.get(server) ?? []).some(entry => entry.order >= beforeFactory)) {
    model.issue('Express middleware order relative to Nest initialization unresolved', factory!);
  }
  return {
    factoryReached,
    instanceCall: (call: CallExpression) => !!server && (resolve(call) === server ||
      member(call.getExpression())?.getName() === 'getHttpAdapter'),
    nest: (endpoints: BackendEndpoint[]) => {
      const outer = server;
      return outer ? endpoints.flatMap(endpoint => extend(endpoint, outer)) : endpoints;
    },
    endpoints: routes.flatMap(({ app, route, endpoint }) => extend({ ...endpoint, chain: route.ids! }, app, route))
  };
}
