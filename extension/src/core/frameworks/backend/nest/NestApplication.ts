import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Node, SyntaxKind, type CallExpression, type SourceFile } from 'ts-morph';
import { array, common, conditional, core, definition, imported, literal, localFunction, member, opaqueObject, prop,
  value } from './NestSyntax';
import { NestModel, type Enhancer } from './NestModel';

const globalKinds: Record<string, Enhancer> = { useGlobalGuards: 'guard', useGlobalInterceptors: 'interceptor', useGlobalPipes: 'pipe' };
const inertCalls = new Set(['get', 'select', 'getUrl', 'useLogger',
  'flushLogs', 'enableShutdownHooks', 'connectMicroservice', 'startAllMicroservices', 'startAllMicroservicesAsync', 'setViewEngine', 'setBaseViewsDir']);

// Application methods that return the application, so a fluent call on their result
// (`app.use(a).use(b)`) is another application call. `listen` and the remaining inert calls
// return something else (a promise, a provider, a microservice).
const fluentCalls = new Set(['use', 'setGlobalPrefix', 'enableVersioning', 'useGlobalGuards', 'useGlobalInterceptors',
  'useGlobalPipes', 'useGlobalFilters', 'enableShutdownHooks', 'setViewEngine', 'setBaseViewsDir', 'init']);
const otherResults = new Set([...inertCalls, 'listen', 'enableCors']);

const normalizeEntry = (file: string) => file.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\.[cm]?[jt]sx?$/, '');

function applicationEntryPoints(root: string): string[][] {
  const read = (file: string) => {
    try {
      return JSON.parse(readFileSync(join(root, file), 'utf8'));
    } catch {
      return {};
    }
  };
  const pkg = read('package.json');
  const cli = read('nest-cli.json');
  const paths = (file: unknown) => {
    if (typeof file !== 'string') return [];
    const name = normalizeEntry(file);
    return name.startsWith('dist/') ? [name, `src/${name.slice(5)}`, name.slice(5)] : [name];
  };
  const start = typeof pkg?.scripts?.start === 'string' ? pkg.scripts.start : '';
  const target = start.match(/^\s*(?:node|ts-node|tsx)\s+["']?([\w./-]+)["']?(?:\s|$)/)?.[1];
  const source = typeof cli?.sourceRoot === 'string' ? cli.sourceRoot : 'src';
  const entry = typeof cli?.entryFile === 'string' ? cli.entryFile : 'main';
  return [paths(target), paths(pkg?.main), cli?.sourceRoot || cli?.entryFile || /^\s*nest start\b/.test(start)
    ? [normalizeEntry(join(source, entry))] : []];
}

// Fastify request hooks around Nest middleware: `early` onRequest hooks added before
// NestFactory.create, `post` onRequest hooks (and CORS) registered after it, `late` the
// preParsing/preValidation/preHandler hooks.
type Hooks = { early: number[]; post: number[]; late: number[]; lateStages: number[]; postSites: Node[] };

// Fastify options that only tune the server and register no request hooks
// (FastifyAdapter spreads them into fastify(), platform-fastify adapters/fastify-adapter.js:89-96).
const inertFastifyOptions = new Set(['trustProxy', 'logger', 'bodyLimit', 'maxParamLength', 'caseSensitive', 'ignoreTrailingSlash',
  'ignoreDuplicateSlashes', 'connectionTimeout', 'keepAliveTimeout', 'forceCloseConnections', 'pluginTimeout',
  'disableRequestLogging', 'requestIdHeader', 'requestIdLogLabel', 'return503OnClosing', 'http2SessionTimeout', 'https', 'http2']);
// Request-path hooks shown as layers. FastifyAdapter.init() registers @fastify/middie
// (fastify-adapter.js:103-108, 408-411) and NestFactory.create calls it (core nest-factory.js:103,
// `await httpServer?.init?.()`). Middie runs app.use and module middleware in its own onRequest
// hook, so onRequest hooks added before create run first and those added after create run after
// Nest middleware. Fastify queues addHook and register calls in call order (fastify.js addHook:
// this.after(...)), so @fastify/cors (enableCors, or the cors option applied at app.init,
// core nest-application.js:62-70, 94) adds its onRequest hook after middie as well.
// preParsing, preValidation and preHandler run after every onRequest hook, in that order.
const lateHooks = ['preParsing', 'preValidation', 'preHandler'];
const responseHooks = new Set(['onSend', 'onResponse', 'onError', 'onTimeout', 'preSerialization', 'onRequestAbort']);
const startupHooks = new Set(['onReady', 'onListen', 'onClose', 'onRoute', 'onRegister']);

// FastifyAdapter itself, or a local subclass of it. Returns the class whose constructor adds hooks.
function fastifyAdapter(node: Node): { subclass?: import('ts-morph').ClassDeclaration } | undefined {
  if (imported(node, '@nestjs/platform-fastify') === 'FastifyAdapter') return {};
  const decl = definition(node);
  if (!Node.isClassDeclaration(decl) || decl.getSourceFile().isDeclarationFile()) return;
  const base = decl.getHeritageClauses().flatMap(clause => clause.getTypeNodes())[0]?.getExpression();
  if (base && imported(base, '@nestjs/platform-fastify') === 'FastifyAdapter') return { subclass: decl };
}

function fastifyOptions(node: Node | undefined, model: NestModel) {
  if (!node) return;
  const options = value(node);
  if (!Node.isObjectLiteralExpression(options) || opaqueObject(options) ||
      options.getProperties().some(field => !inertFastifyOptions.has((field as import('ts-morph').PropertyAssignment).getName()))) {
    model.issue('Fastify adapter options unresolved', node);
  }
}

// Hooks added on the Fastify instance before NestFactory.create, in registration order. Fastify
// queues request hooks behind earlier registrations (fastify.js addHook: this.after(...)), so a
// plugin registered on the adapter keeps the answer partial.
function fastifyHooks(adapter: import('ts-morph').NewExpression, fastify: { subclass?: import('ts-morph').ClassDeclaration },
                      argument: Node, model: NestModel, hooks: Hooks) {
  const added: { call: CallExpression; cond: boolean }[] = [];
  const hookCall = (getInstance: Node) => {
    const access = getInstance.getParent();
    const call = access?.getParent();
    return Node.isCallExpression(getInstance) && Node.isPropertyAccessExpression(access) && access.getName() === 'addHook' &&
      Node.isCallExpression(call) && call.getExpression() === access ? call : undefined;
  };
  if (fastify.subclass) {
    const members = fastify.subclass.getMembers();
    if (members.some(entry => !Node.isConstructorDeclaration(entry))) model.issue('custom HTTP adapter members unresolved', fastify.subclass);
    const ctor = fastify.subclass.getConstructors()[0];
    // Without a constructor the arguments reach FastifyAdapter unchanged.
    if (!ctor) for (const arg of adapter.getArguments()) fastifyOptions(arg, model);
    const params = ctor?.getParameters() ?? [];
    for (const statement of ctor?.getStatements() ?? []) {
      const expression = Node.isExpressionStatement(statement) ? statement.getExpression() : undefined;
      if (Node.isCallExpression(expression) && expression.getExpression().getKind() === SyntaxKind.SuperKeyword) {
        for (const arg of expression.getArguments()) {
          const index = params.findIndex(param => definition(arg) === param);
          if (index === -1) fastifyOptions(arg, model);
          else fastifyOptions(adapter.getArguments()[index], model);
        }
        continue;
      }
      const getInstance = Node.isCallExpression(expression) ? expression.getExpression() : undefined;
      const inner = Node.isPropertyAccessExpression(getInstance) ? getInstance.getExpression() : undefined;
      const target = Node.isCallExpression(inner) ? inner.getExpression() : undefined;
      const call = inner && hookCall(inner);
      if (call && Node.isPropertyAccessExpression(target) && target.getName() === 'getInstance' &&
          target.getExpression().getKind() === SyntaxKind.ThisKeyword) added.push({ call, cond: false });
      else model.issue('custom HTTP adapter constructor unresolved', statement);
    }
  } else {
    for (const arg of adapter.getArguments()) fastifyOptions(arg, model);
  }
  const constructed = added.length;
  const variable = adapter.getParent();
  const name = Node.isVariableDeclaration(variable) ? variable.getNameNode() : undefined;
  if (Node.isVariableDeclaration(variable) && variable.getInitializer() === adapter && Node.isIdentifier(name)) {
    // References to the adapter outside NestFactory.create: `adapter.getInstance().addHook(...)`
    // at module top level adds a hook; any other use may configure the server.
    const references = new Set([...name.findReferencesAsNodes(),
      ...Node.isIdentifier(argument) ? argument.findReferencesAsNodes() : []]);
    for (const reference of references) {
      const parent = reference.getParent();
      if (reference === argument || reference === name || Node.isExportSpecifier(parent) || Node.isImportSpecifier(parent) || Node.isImportClause(parent)) continue;
      if (Node.isPropertyAccessExpression(parent) && parent.getName() === 'getInstance') {
        const call = hookCall(parent.getParent()!);
        if (call) {
          // Unconditional when it is a statement in the block (or module) that declares the
          // adapter, before NestFactory.create when both share that block.
          const statement = call.getParent();
          const container = variable.getVariableStatement()?.getParent();
          const unconditional = Node.isExpressionStatement(statement) && statement.getParent() === container &&
            !(argument.getSourceFile() === call.getSourceFile() && argument.getStart() < call.getStart());
          added.push({ call, cond: !unconditional });
          continue;
        }
      }
      const access = Node.isPropertyAccessExpression(parent) ? parent : undefined;
      model.issue(access?.getName() === 'register' ? 'Fastify plugin registration unresolved' : 'pre-configured HTTP server unresolved',
        access ?? reference);
    }
    const later = added.slice(constructed);
    if (new Set(later.map(({ call }) => call.getSourceFile())).size > 1) model.issue('Fastify hook order across files unresolved', adapter);
    later.sort((a, b) => a.call.getStart() - b.call.getStart());
    added.splice(constructed, later.length, ...later);
  } else if (argument !== adapter && !adapter.getAncestors().includes(argument)) {
    model.issue('pre-configured HTTP server unresolved', argument);
  }
  const late: { stage: number; id: number }[] = [];
  for (const [index, { call, cond }] of added.entries()) {
    const [name, fn] = call.getArguments();
    const hook = literal(name);
    if (cond) model.issue('conditional Fastify hook', call);
    if (hook && responseHooks.has(hook)) {
      model.notes.add(`# not shown: Fastify ${hook} hooks (response path)`);
      continue;
    }
    if (hook && startupHooks.has(hook)) continue;
    if (hook !== 'onRequest' && !(hook && lateHooks.includes(hook)) || !fn || call.getArguments().length !== 2) {
      model.issue('Fastify hook unresolved', call);
      continue;
    }
    const target = value(fn);
    const decl = Node.isIdentifier(target) ? definition(target) : target;
    const defSite = decl && !decl.getSourceFile().isDeclarationFile() ? model.site(decl) : undefined;
    const id = model.add({
      ...model.site(call), kind: 'middleware', scope: 'app', name: Node.isIdentifier(target) ? target.getText() : `${hook} hook`,
      def: defSite && [defSite.file, defSite.line], via: [`fastify addHook ${JSON.stringify(hook)}`],
      flags: cond ? ['cond'] : undefined
    });
    if (hook !== 'onRequest') late.push({ stage: lateHooks.indexOf(hook!), id });
    else if (index >= constructed && argument.getSourceFile() === call.getSourceFile() && argument.getStart() < call.getStart()) {
      hooks.post.push(id);
      hooks.postSites.push(call);
    } else hooks.early.push(id);
  }
  late.sort((a, b) => a.stage - b.stage);
  hooks.late.push(...late.map(({ id }) => id));
  hooks.lateStages.push(...late.map(({ stage }) => stage));
}

// The Fastify hook @fastify/cors registers on: onRequest unless the options name another
// (`hook: 'preHandler'`, fastify-cors index.js). Returns -1 for onRequest, the lateHooks index for
// a modelled later hook, or undefined when the options or hook name are not statically known.
function corsHook(options: Node | undefined, model: NestModel, site: Node): number | undefined {
  if (!options) return -1;
  const resolved = value(options);
  if (resolved?.getKind() === SyntaxKind.TrueKeyword) return -1;
  if (!Node.isObjectLiteralExpression(resolved) || opaqueObject(resolved)) {
    model.issue('Fastify CORS hook unresolved', site);
    return;
  }
  const hook = prop(resolved, 'hook');
  if (!hook) return -1;
  const name = literal(hook);
  // A hook name moves CORS out of the onRequest group; its order is reported but kept partial.
  model.issue('Fastify CORS hook option', hook);
  if (name === 'onRequest') return -1;
  if (name && lateHooks.includes(name)) return lateHooks.indexOf(name);
  model.issue('Fastify CORS hook unresolved', hook);
}

// Calls placed after a return or throw of `frame` (other than its final statement) run only on some paths.
function afterExit(body: Node, frame: Node | undefined, calls: CallExpression[]) {
  const last = Node.isBlock(body) || Node.isSourceFile(body) ? body.getStatements().at(-1) : undefined;
  const exits = [...body.getDescendantsOfKind(SyntaxKind.ReturnStatement), ...body.getDescendantsOfKind(SyntaxKind.ThrowStatement)]
    .filter(statement => statement !== last && statement.getFirstAncestor(parent => Node.isFunctionLikeDeclaration(parent)) === frame);
  return calls.filter(call => exits.some(statement => statement.getEnd() <= call.getStart()));
}

export function nestApplication(projectRoot: string, files: SourceFile[], model: NestModel) {
  const calls = files.flatMap(file => file.getDescendantsOfKind(SyntaxKind.CallExpression));
  const factories = calls.filter(call => {
    const access = member(call.getExpression());
    return access?.getName() === 'create' && core(access.getExpression()) === 'NestFactory';
  });
  const globals: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
  const excludes: Node[] = [];
  const mounted: { path?: string; ids: number[] }[] = [];
  const hooks: Hooks = { early: [], post: [], late: [], lateStages: [], postSites: [] };
  // CORS on Fastify is an onRequest hook added after middie (see lateHooks above).
  const fastifyCors: { id: number; call: Node; direct: boolean; stage?: number }[] = [];
  let prefix = '';
  let prefixSite: Node | undefined;
  let versioning: Node | undefined;
  let defaultVersion: Node | undefined;
  let uriVersioning = false;
  let versionPrefix = 'v';
  let factory = factories[0];
  let alternatives = factories.slice(1);
  if (alternatives.length) {
    for (const entries of applicationEntryPoints(projectRoot)) {
      const candidates = factories.filter(call => entries.includes(
        normalizeEntry(relative(projectRoot, call.getSourceFile().getFilePath()))));
      if (!candidates.length) continue;
      if (candidates.length === 1) {
        factory = candidates[0];
        alternatives = [];
      }
      break;
    }
  }
  if (!factory) {
    model.issue('NestFactory.create unresolved', files.find(file => /\/main\.[^/]+$/.test(file.getFilePath())) ?? files[0] ?? { file: 'package.json', line: 1 });
    return { globals, mounted, hooks, excludes, prefix, prefixSite, versioning, defaultVersion, versionPrefix, uriVersioning };
  }
  if (alternatives.length) model.issue('multiple Nest applications', alternatives[0]);
  const [root, second, third] = factory.getArguments();
  const adapter = value(second);
  const adapterName = Node.isNewExpression(adapter) && imported(adapter.getExpression(), '@nestjs/platform-express');
  const fastify = Node.isNewExpression(adapter) ? fastifyAdapter(adapter.getExpression()) : undefined;
  if (third || Node.isNewExpression(adapter)) {
    if (adapterName !== 'ExpressAdapter') model.issue('custom or Fastify HTTP adapter', second ?? factory);
    if (Node.isNewExpression(adapter) && fastify) {
      fastifyHooks(adapter, fastify, second!, model, hooks);
    } else if (Node.isNewExpression(adapter)) {
      const instance = adapter.getArguments()[0];
      // A separately constructed adapter may already have middleware on its instance.
      if (instance || second !== adapter && !adapter.getAncestors().some(ancestor => ancestor === second)) {
        model.issue('pre-configured HTTP server unresolved', instance ?? second ?? factory);
      }
    }
  }
  let optionCors: Node | undefined;
  const options = value(third ?? (Node.isNewExpression(adapter) ? undefined : second));
  if (options && options.getKind() !== SyntaxKind.UndefinedKeyword && options.getText() !== 'undefined') {
    if (opaqueObject(options)) model.issue('application options unresolved', options);
    const cors = prop(options, 'cors');
    const enable = value(cors);
    if (enable?.getKind() === SyntaxKind.TrueKeyword || Node.isObjectLiteralExpression(enable) ||
        Node.isArrowFunction(enable) || Node.isFunctionExpression(enable)) {
      optionCors = cors;
    } else if (cors && enable?.getKind() !== SyntaxKind.FalseKeyword) model.issue('CORS option unresolved', cors);
  }

  const variable = factory.getFirstAncestorByKind(SyntaxKind.VariableDeclaration);
  const body = variable?.getFirstAncestorByKind(SyntaxKind.Block) ?? factory.getSourceFile();
  if (!variable || variable.getVariableStatement()?.getDeclarationKind() !== 'const' ||
      value(variable.getInitializer()) !== factory) model.issue('application receiver unresolved', factory);
  if (conditional(factory, body)) model.issue('conditional application creation', factory);
  const bootstrap = body.getParent();
  if (Node.isFunctionDeclaration(bootstrap)) {
    const invocations = calls.filter(call => definition(call.getExpression()) === bootstrap);
    if (invocations.length !== 1 || conditional(invocations[0], invocations[0].getSourceFile())) {
      model.issue('bootstrap execution unresolved', factory);
    }
  } else if (!Node.isSourceFile(body)) model.issue('bootstrap execution unresolved', factory);

  const onApp = (expression: Node) => !!variable && value(expression) === factory;
  let initialized = false;
  // Walks application calls in source order. A local setup helper that receives the
  // application (`setupApp(app)`, sync or awaited) is walked in place with its parameter
  // standing for the application; `outer` marks a helper invoked conditionally.
  const walk = (list: CallExpression[], isApp: (node: Node) => boolean, boundary: Node, outer: boolean, helpers: Set<Node>) => {
    // The application is followed through method calls, call arguments (helpers) and const
    // aliases only. Any other use (`{ app }`, `[app]`, assignment, return) may register layers
    // out of sight.
    for (const reference of boundary.getDescendantsOfKind(SyntaxKind.Identifier)) {
      const parent = reference.getParent();
      if (Node.isPropertyAccessExpression(parent) && parent.getNameNode() === reference ||
          (Node.isVariableDeclaration(parent) || Node.isParameterDeclaration(parent)) && parent.getNameNode() === reference ||
          !isApp(reference) && !(Node.isShorthandPropertyAssignment(parent) &&
            parent.getValueSymbol()?.getDeclarations().some(decl => Node.isVariableDeclaration(decl) || Node.isParameterDeclaration(decl) ?
              isApp(decl.getNameNode()) || decl === variable && !!variable : false))) continue;
      const called = Node.isPropertyAccessExpression(parent) && parent.getExpression() === reference &&
        Node.isCallExpression(parent.getParent()) && (parent.getParent() as CallExpression).getExpression() === parent;
      const argument = Node.isCallExpression(parent) && parent.getArguments().includes(reference);
      const alias = Node.isVariableDeclaration(parent) && parent.getInitializer() === reference &&
        parent.getVariableStatement()?.getDeclarationKind() === 'const' && Node.isIdentifier(parent.getNameNode());
      if (!called && !argument && !alias) model.issue('application reference unresolved', reference);
    }
    // The call whose result an expression is, when that call is made on the application.
    const appCall = (node: Node): CallExpression | undefined => {
      const call = value(node);
      const access = Node.isCallExpression(call) ? member(call.getExpression()) : undefined;
      return access && appLike(access.getExpression()) ? call as CallExpression : undefined;
    };
    // The application itself or the result of a fluent application call (`app.use(a)` in `app.use(a).use(b)`).
    const appLike = (node: Node): boolean => {
      if (isApp(node)) return true;
      const call = appCall(node);
      return !!call && fluentCalls.has(member(call.getExpression())!.getName());
    };
    const involves = (call: CallExpression) => {
      const access = member(call.getExpression());
      return access && appLike(access.getExpression()) ? !inertCalls.has(access.getName()) : call.getArguments().some(arg => appLike(arg));
    };
    // A call's receiver is evaluated before it: place `app.use(a)` before `app.use(a).use(b)`.
    const ordered: CallExpression[] = [];
    const pending = new Set(list);
    const place = (call: CallExpression) => {
      if (!pending.delete(call)) return;
      const receiver = member(call.getExpression())?.getExpression();
      const inner = receiver && value(receiver);
      if (Node.isCallExpression(inner) && pending.has(inner)) place(inner);
      ordered.push(call);
    };
    list.forEach(place);
    for (const call of ordered) {
      // `setupApp(app, register(app))` runs register first; the walk visits the outer call first.
      const ancestors = call.getAncestors();
      if (involves(call) && ancestors.slice(0, ancestors.indexOf(boundary as never)).some(ancestor => Node.isCallExpression(ancestor) &&
          ancestor.getArguments().some(arg => arg === call || ancestors.includes(arg)) && involves(ancestor))) {
        model.issue('application call order unresolved', call);
      }
      const access = member(call.getExpression());
      const receiver = access && appCall(access.getExpression());
      if (receiver && !appLike(access.getExpression()) && !otherResults.has(member(receiver.getExpression())!.getName())) {
        model.issue('application call chain unresolved', call);
        continue;
      }
      if (!access || !appLike(access.getExpression())) {
        const positions = call.getArguments().flatMap((arg, index) => appLike(arg) ? [index] : []);
        if (!positions.length) continue;
        const callee = member(call.getExpression());
        if (callee && ['createDocument', 'setup'].includes(callee.getName()) &&
            imported(callee.getExpression(), '@nestjs/swagger') === 'SwaggerModule') continue;
        const helper = Node.isIdentifier(call.getExpression()) ? localFunction(call.getExpression()) : undefined;
        const helperBody = helper?.getBody();
        const parameter = helper?.getParameters()[positions[0]];
        // An async helper only finishes its registrations before the caller continues when awaited.
        const awaited = Node.isAwaitExpression(call.getParent());
        if (!helper || !Node.isBlock(helperBody) || positions.length > 1 || !parameter || helpers.has(helper) || helpers.size > 8 ||
            !Node.isIdentifier(parameter.getNameNode()) || parameter.isRestParameter() ||
            helper.isAsync() && !awaited || !Node.isArrowFunction(helper) && helper.isGenerator()) {
          model.issue('application passed to unresolved call', call);
          continue;
        }
        // Default parameter values run when the helper is called and are not walked.
        const defaults = helper.getParameters().find(param => param.getDescendantsOfKind(SyntaxKind.CallExpression).length);
        if (defaults) model.issue('setup helper parameter default unresolved', defaults);
        // Registrations inside a conditionally invoked helper are reported as conditional at their sites.
        const cond = outer || conditional(call, boundary);
        // Registrations after an early return or throw in the helper run only on some paths.
        const inner = helperBody.getDescendantsOfKind(SyntaxKind.CallExpression);
        const early = afterExit(helperBody, helper, inner);
        const isParameter = (node: Node) => definition(value(node)) === parameter;
        walk(inner.filter(entry => !early.includes(entry)), isParameter, helperBody, cond, new Set(helpers).add(helper));
        walk(early, isParameter, helperBody, true, new Set(helpers).add(helper));
        continue;
      }
      const name = access.getName();
      const args = call.getArguments();
      if (inertCalls.has(name)) continue;
      if (name === 'listen' || name === 'init') {
        if (outer || conditional(call, boundary)) model.issue('conditional application initialization', call);
        initialized = true;
        continue;
      }
      if (initialized) {
        model.issue(`application registration after listen/init: ${name}`, call);
        continue;
      }
      const cond = outer || conditional(call, boundary);
      if (cond) model.issue('conditional registration', call);
      if (name === 'setGlobalPrefix') {
        prefixSite = call;
        prefix = cond ? '<?>' : literal(args[0]) ?? '<?>';
        if (prefix === '<?>') model.issue('prefix unresolved', call);
        excludes.length = 0;
        const options = value(args[1]);
        if (options && opaqueObject(options)) model.issue('prefix options unresolved', args[1]);
        excludes.push(...array(prop(options, 'exclude'), node => model.issue('prefix exclusions unresolved', node)));
      } else if (name === 'enableVersioning') {
        versioning = call;
        // enableVersioning(options = { type: VersioningType.URI }) (core nest-application.js:168).
        const options = args.length ? value(args[0]) : undefined;
        const type = value(prop(options, 'type'));
        const uri = !args.length || Node.isPropertyAccessExpression(type) && type.getName() === 'URI' &&
          common(type.getExpression()) === 'VersioningType' || type?.getText() === '0';
        uriVersioning = !!uri;
        if (!uri || args.length && (!options || opaqueObject(options)) || cond) model.issue('URI versioning configuration unresolved', call);
        const prefixOption = value(prop(options, 'prefix'));
        versionPrefix = prefixOption?.getKind() === SyntaxKind.FalseKeyword ? '' : literal(prefixOption) ?? 'v';
        if (prefixOption && prefixOption.getKind() !== SyntaxKind.FalseKeyword && literal(prefixOption) === undefined) {
          model.issue('version prefix unresolved', prefixOption);
          versionPrefix = '<?>';
        }
        defaultVersion = prop(options, 'defaultVersion');
      } else if (name === 'enableCors') {
        const cors = model.add({ ...model.site(call), scope: 'app', kind: 'middleware', name: 'cors',
          call: args.length ? `(${args.map(arg => arg.getText()).join(', ')})` : undefined, via: ['enableCors'],
          flags: cond ? ['cond'] : undefined });
        if (fastify) fastifyCors.push({ id: cors, call, direct: boundary === body && !outer, stage: corsHook(args[0], model, call) });
        else mounted.push({ ids: [cors] });
      } else if (name === 'use') {
        const mount = literal(args[0]);
        const first = value(args[0]);
        if (Node.isArrayLiteralExpression(first) && first.getElements().some(element => literal(element) !== undefined) ||
            Node.isRegularExpressionLiteral(first) || mount && /[+*?()[\]{}]/.test(mount)) {
          model.issue('app.use path binding unresolved', call);
        } else {
          mounted.push({ path: mount, ids: model.bind(mount === undefined ? args : args.slice(1), 'middleware', 'app', call,
            ['app.use', ...mount ? [JSON.stringify(mount)] : []], { conditional: cond }) });
        }
      } else if (globalKinds[name]) {
        const kind = globalKinds[name];
        globals[kind].push(...model.bind(args, kind, 'app', call, [name], { conditional: cond }, false));
      } else if (name === 'useGlobalFilters') model.notes.add('# not shown: exception filters (error path)');
      else model.issue(`unrecognized app call ${name}`, call);
    }
  };
  const after = calls.filter(call => call.getSourceFile() === factory.getSourceFile() && call.getStart() > factory.getStart());
  const exited = afterExit(body, Node.isSourceFile(body) ? undefined : body.getParent(), after);
  walk(after.filter(call => !exited.includes(call)), onApp, body, false, new Set());
  if (exited.length) walk(exited, onApp, body, true, new Set());
  // Nest applies the CORS option during init, before parser and module middleware registration.
  const corsOption = optionCors && model.add({ ...model.site(optionCors.getParent() ?? optionCors), scope: 'app',
    kind: 'middleware', name: 'cors', via: [`app option cors: ${optionCors.getText()}`] });
  if (fastify) {
    // enableCors and post-create hooks interleave in call order, which may span setup helpers.
    // Call order is source order only when every call is a statement of the bootstrap body itself.
    // CORS on a later hook joins that stage after the hooks registered before NestFactory.create.
    // An unresolved hook name stays with onRequest, reported partial by corsHook.
    const optionStage = corsOption !== undefined ? corsHook(value(optionCors), model, optionCors!) : -1;
    for (const { id, stage } of [...fastifyCors, ...corsOption !== undefined ? [{ id: corsOption, stage: optionStage }] : []]) {
      if (stage === undefined || stage < 0) continue;
      const index = hooks.lateStages.findIndex(entry => entry > stage);
      const at = index === -1 ? hooks.late.length : index;
      hooks.late.splice(at, 0, id);
      hooks.lateStages.splice(at, 0, stage);
    }
    const onRequest = fastifyCors.filter(({ stage }) => stage === undefined || stage < 0);
    const post = [...hooks.post.map((id, index) => ({ id, call: hooks.postSites[index], direct: true })), ...onRequest];
    if (onRequest.length && hooks.post.length) {
      const frame = (node: Node) => node.getFirstAncestor(parent => Node.isFunctionLikeDeclaration(parent));
      if (post.every(({ call, direct }) => direct && call.getSourceFile() === factory.getSourceFile() &&
          frame(call) === frame(factory))) post.sort((a, b) => a.call.getStart() - b.call.getStart());
      else model.issue('Fastify CORS order relative to hooks unresolved', factory);
    }
    hooks.post.splice(0, hooks.post.length, ...post.map(({ id }) => id),
      ...corsOption !== undefined && !(optionStage !== undefined && optionStage >= 0) ? [corsOption] : []);
  } else if (corsOption !== undefined) mounted.push({ ids: [corsOption] });
  return { root, globals, mounted, hooks, excludes, prefix, prefixSite, versioning, defaultVersion, versionPrefix, uriVersioning };
}

export type NestApplication = ReturnType<typeof nestApplication>;
