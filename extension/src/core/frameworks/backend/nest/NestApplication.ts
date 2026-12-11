import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Node, SyntaxKind, type CallExpression, type SourceFile } from 'ts-morph';
import { array, common, conditional, core, definition, functionScope, imported, literal, localFunction, member, opaqueObject, prop,
  value } from './NestSyntax';
import { NestModel, type Enhancer } from './NestModel';
import { joinPath } from '../PathMatch';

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
type Hooks = { early: number[]; post: number[]; late: number[] };
// A request hook layer. `stage` is -1 for onRequest, else the lateHooks index. `post` hooks are
// registered after NestFactory.create; `direct` ones are statements of the bootstrap body itself,
// so their call order is their source order.
type HookEntry = { id: number; stage: number; call: Node; post: boolean; direct: boolean; cors?: boolean };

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
// Fastify instance methods that return the instance, so `getInstance().decorateReply(...).addHook(...)`
// stays on it. Checked in fastify 5.11.0 (fastify.js:577-616 addHook, :720-725 setNotFoundHandler,
// :767-783 setErrorHandler; lib/decorate.js:75-79 decorate, :130-135 decorateReply, :137-142
// decorateRequest; lib/content-type-parser.js:346-366 addContentTypeParser) and fastify 4.28.1
// (fastify.js:648-683 addHook, :801-805 setNotFoundHandler, :845-853 setErrorHandler;
// lib/decorate.js:65-69, :113-118, :120-125; lib/contentTypeParser.js:328-348). Only addHook adds
// a request layer; setErrorHandler and setNotFoundHandler act on the error and 404 paths.
const instanceMethods = new Set(['addHook', 'decorate', 'decorateRequest', 'decorateReply', 'addContentTypeParser',
  'setErrorHandler', 'setNotFoundHandler']);
const wrapped = (node: Node | undefined) => Node.isParenthesizedExpression(node) || Node.isAsExpression(node) ||
  Node.isSatisfiesExpression(node) || Node.isNonNullExpression(node);
const unwrapUp = (node: Node) => {
  while (wrapped(node.getParent())) node = node.getParent()!;
  return node;
};

// The layer for `fastify.addHook(name, fn)`, or undefined when it adds none on the request path.
// The hook name must be a literal and fn a function the analysis can name.
function hookEntry(call: CallExpression, cond: boolean, model: NestModel): { id: number; stage: number } | undefined {
  const [name, fn] = call.getArguments();
  const hook = literal(name);
  if (cond) model.issue('conditional Fastify hook', call);
  if (hook && responseHooks.has(hook)) {
    model.notes.add(`# not shown: Fastify ${hook} hooks (response path)`);
    return;
  }
  if (hook && startupHooks.has(hook)) return;
  const target = value(fn);
  const decl = Node.isIdentifier(target) ? definition(target) : target;
  const named = Node.isArrowFunction(target) || Node.isFunctionExpression(target) || Node.isIdentifier(target) &&
    (Node.isFunctionDeclaration(decl) || Node.isImportSpecifier(decl) || Node.isImportClause(decl));
  if (hook !== 'onRequest' && !(hook && lateHooks.includes(hook)) || !fn || !named || call.getArguments().length !== 2) {
    model.issue('Fastify hook unresolved', call);
    return;
  }
  const defSite = decl && !decl.getSourceFile().isDeclarationFile() ? model.site(decl) : undefined;
  const id = model.add({
    ...model.site(member(call.getExpression())?.getNameNode() ?? call), kind: 'middleware', scope: 'app', name: Node.isIdentifier(target) ? target.getText() : `${hook} hook`,
    def: defSite && [defSite.file, defSite.line], via: [`fastify addHook ${JSON.stringify(hook)}`],
    flags: cond ? ['cond'] : undefined
  });
  return { id, stage: hook === 'onRequest' ? -1 : lateHooks.indexOf(hook!) };
}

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
                      argument: Node, model: NestModel, entries: HookEntry[]) {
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
  for (const [index, { call, cond }] of added.entries()) {
    const entry = hookEntry(call, cond, model);
    if (!entry) continue;
    const post = index >= constructed && argument.getSourceFile() === call.getSourceFile() && argument.getStart() < call.getStart();
    entries.push({ ...entry, call, post, direct: post });
  }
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
    .filter(statement => statement !== last && statement.getFirstAncestor(parent => functionScope(parent)) === frame);
  return calls.filter(call => exits.some(statement => statement.getEnd() <= call.getStart()));
}

// Whether the application a NestFactory.create call builds serves HTTP. Only listen() binds a port
// (core nest-application.js listen); init() wires modules and lifecycle hooks but accepts no
// requests by itself. An application created with an HTTP adapter or server instance does serve
// through that server once initialized (`new ExpressAdapter(server)` with `http.createServer(server)`,
// serverless-express, `functions.https.onRequest`), so it is never idle. 'serving' when a call chain
// on the instance reaches listen() or the instance is returned or exported; 'idle' only when the
// factory takes the module and at most a readable options object and every use of the instance is a
// direct call that cannot serve: get(), select() or resolve() (their results are providers), or
// init(), close(), useLogger() or enableShutdownHooks() as a statement of its own; undefined (not
// decided) for anything else. The modules of an idle application are never walked, so an unresolved
// import in its module tree does not matter.
const readsOnly = new Set(['get', 'select', 'resolve']);
const lifecycleOnly = new Set(['init', 'close', 'useLogger', 'enableShutdownHooks']);
// Application methods that return the application itself, so `.listen` after them is still the
// application listening. Any other result (a provider from get/resolve/select, the HTTP adapter or
// server, a value derived from those) may be a separate server that never dispatches to Nest.
const listenReceivers = new Set([...fluentCalls, 'enableCors', 'useWebSocketAdapter', 'useStaticAssets', 'useBodyParser']);
const chainEnd = (start: Node) => {
  let at = start;
  while (wrapped(at.getParent()) || Node.isAwaitExpression(at.getParent())) at = at.getParent()!;
  return at;
};
// The calls of the property-access call chain rooted at `use`, with their method names.
function callChain(use: Node) {
  const chain: { call: CallExpression; name: string }[] = [];
  let receiver = use;
  for (;;) {
    const access = receiver.getParent();
    const call = access?.getParent();
    if (!Node.isPropertyAccessExpression(access) || access.getExpression() !== receiver ||
        !Node.isCallExpression(call) || call.getExpression() !== access) break;
    chain.push({ call, name: access.getName() });
    receiver = chainEnd(call);
  }
  return chain;
}
// Whether a `const` holding a value read from the application has `.listen` called on it.
function listensThrough(end: Node) {
  const holder = end.getParent();
  const name = Node.isVariableDeclaration(holder) && holder.getInitializer() === end ? holder.getNameNode() : undefined;
  if (!Node.isIdentifier(name)) return false;
  return name.findReferencesAsNodes().some(reference => reference !== name &&
    callChain(unwrapUp(reference)).some(({ name: method }) => method === 'listen'));
}
function servingRole(factory: CallExpression): 'serving' | 'idle' | undefined {
  let node: Node = factory;
  while (wrapped(node.getParent()) || Node.isAwaitExpression(node.getParent())) node = node.getParent()!;
  const holder = node.getParent();
  if (Node.isReturnStatement(holder)) return 'serving';
  const name = Node.isVariableDeclaration(holder) && holder.getInitializer() === node &&
    holder.getVariableStatement()?.getDeclarationKind() === 'const' ? holder.getNameNode() : undefined;
  if (!Node.isIdentifier(name)) return;
  if (Node.isVariableDeclaration(holder) && holder.getVariableStatement()?.isExported()) return 'serving';
  const [, second, third] = factory.getArguments();
  const options = second && value(second);
  let idle = !third && (!second || Node.isObjectLiteralExpression(options) && !opaqueObject(options));
  let serving = false;
  // A listener reached through a provider or another value obtained from the application.
  let derived = false;
  for (const reference of name.findReferencesAsNodes()) {
    if (reference === name) continue;
    const use = unwrapUp(reference);
    const parent = use.getParent();
    if (Node.isReturnStatement(parent) || Node.isExportAssignment(parent) || Node.isExportSpecifier(parent)) {
      serving = true;
      continue;
    }
    // Follow the call chain rooted at the instance: `app.enableShutdownHooks().listen(9090)` listens,
    // `app.get(OpsServer).listen(9090)` is another server listening.
    const chain = callChain(use);
    let onApp = true;
    for (const { name: method } of chain) {
      if (method === 'listen') {
        if (onApp) serving = true;
        else derived = true;
      }
      onApp &&= listenReceivers.has(method);
    }
    const first = chain[0]?.call;
    const methodName = chain[0]?.name;
    if (!first || !methodName) {
      idle = false;
      continue;
    }
    if (readsOnly.has(methodName)) {
      if (listensThrough(chainEnd(chain.at(-1)!.call))) derived = true;
      continue;
    }
    if (!lifecycleOnly.has(methodName) || !Node.isExpressionStatement(chainEnd(first).getParent())) idle = false;
  }
  if (derived) return;
  return serving ? 'serving' : idle ? 'idle' : undefined;
}

// The project files that may run in the process started from `entries`: the entry files and every
// file they import, re-export, require or dynamically import, transitively (module-level code of an
// imported file runs, and any function it holds may be called). `unsure` when a relative module
// reference in one of them does not resolve to a project file, so a reachable file may be missing.
function reachableFiles(entries: SourceFile[], files: SourceFile[]) {
  const project = new Set(files);
  const seen = new Set<SourceFile>(entries);
  const queue = [...entries];
  let unsure = false;
  while (queue.length) {
    const file = queue.pop()!;
    const resolved = new Set(file.getLiteralsReferencingOtherSourceFiles());
    if (file.getImportStringLiterals().some(literal => !resolved.has(literal) && /^\.\.?(?:\/|$)/.test(literal.getLiteralText()))) {
      unsure = true;
    }
    for (const next of file.getReferencedSourceFiles()) {
      if (!project.has(next) || seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return { files: seen, unsure };
}

// The one application that serves HTTP among several, when the others are idle (see servingRole).
function servingApplication(list: CallExpression[]) {
  const roles = new Map(list.map(call => [call, servingRole(call)]));
  const live = list.filter(call => roles.get(call) !== 'idle');
  return live.length === 1 && roles.get(live[0]) === 'serving' ? live[0] : undefined;
}

// Express methods on the outer server that only configure settings or start it (express application.js).
const outerInert = new Set(['set', 'enable', 'disable', 'engine', 'listen']);

// `const server = express()` (default or namespace import), the server a `new ExpressAdapter(server)` wraps.
function expressServer(node: Node | undefined) {
  const decl = definition(node);
  if (!Node.isVariableDeclaration(decl) || decl.getVariableStatement()?.getDeclarationKind() !== 'const' ||
      decl.getVariableStatement()?.isExported()) return;
  const init = value(decl.getInitializer());
  const target = Node.isCallExpression(init) && !init.getArguments().length ? init.getExpression().getSymbol()?.getDeclarations()[0] : undefined;
  if ((Node.isImportClause(target) || Node.isNamespaceImport(target)) &&
      target.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue() === 'express') return decl;
}

// `Router()` / `express.Router()` or `express()`: a sub-router or sub-application whose own layers are
// not indexed. Other express exports (`express.json()`, `express.static(...)`) are plain middleware.
function expressSubRouter(node: Node | undefined) {
  const init = value(node);
  if (!Node.isCallExpression(init)) return false;
  const callee = init.getExpression();
  const access = member(callee);
  const decl = (access ? access.getExpression() : callee).getSymbol()?.getDeclarations()[0];
  if (decl?.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue() !== 'express') return false;
  if (access) return access.getName() === 'Router';
  return Node.isImportSpecifier(decl) ? decl.getName() === 'Router' : Node.isImportClause(decl) || Node.isNamespaceImport(decl);
}

// Methods registering routes or layers on an Express router or application.
const routerMethods = new Set(['use', 'route', 'param', 'all', 'get', 'post', 'put', 'patch', 'delete', 'options', 'head']);

// Whether a handler mounted on the outer server is (or may be) a router holding layers of its own:
// an express sub-router or sub-application, a route method chained on a call (`Router().get(...)`),
// or a variable on which route methods are called (`router.use(audit)`), whatever created it.
function routerLike(node: Node): boolean {
  const init = value(node);
  if (expressSubRouter(init)) return true;
  const access = Node.isCallExpression(init) ? member(init.getExpression()) : undefined;
  if (access && routerMethods.has(access.getName()) && Node.isCallExpression(value(access.getExpression()))) return true;
  const decl = Node.isIdentifier(node) ? definition(node) : undefined;
  if (!Node.isVariableDeclaration(decl)) return false;
  const name = decl.getName();
  return decl.getSourceFile().getDescendantsOfKind(SyntaxKind.Identifier).some(reference => {
    if (reference.getText() !== name || reference === decl.getNameNode()) return false;
    const use = member(reference.getParentIfKind(SyntaxKind.PropertyAccessExpression));
    return use?.getExpression() === reference && routerMethods.has(use.getName()) &&
      use.getParentIfKind(SyntaxKind.CallExpression)?.getExpression() === use && definition(reference) === decl;
  });
}

// Whether the first argument of a multi-argument `use` may be a mount path that is not a literal: a
// string (or string array) typed expression, or an untyped one that is not a call creating a handler.
function pathLike(node: Node) {
  const resolved = value(node);
  if (Node.isArrowFunction(resolved) || Node.isFunctionExpression(resolved) || Node.isFunctionDeclaration(definition(node))) return false;
  const stringy = (type: import('ts-morph').Type): boolean => type.isString() || type.isStringLiteral() || type.isTemplateLiteral() ||
    type.getSymbol()?.getName() === 'RegExp' ||
    type.isUnion() && type.getUnionTypes().every(stringy) || type.isArray() && stringy(type.getArrayElementTypeOrThrow());
  const type = node.getType();
  return stringy(type) || (type.isAny() || type.isUnknown()) && !Node.isCallExpression(resolved) && !Node.isNewExpression(resolved);
}

// The module-level statement whose execution reaches `node`: the statement holding it or, for a
// function declaration, the one unconditional statement calling it. Undefined otherwise.
function moduleStatement(node: Node): Node | undefined {
  const top = node.getParentWhile(parent => !Node.isSourceFile(parent));
  if (!Node.isFunctionDeclaration(top)) return top;
  const name = top.getName();
  const invocations = top.getSourceFile().getDescendantsOfKind(SyntaxKind.CallExpression)
    .filter(call => name && call.getExpression().getText() === name && definition(call.getExpression()) === top);
  if (invocations.length === 1 && !conditional(invocations[0], top.getSourceFile())) return moduleStatement(invocations[0]);
}

// Express runs layers in registration order, so `server.use` calls that run before the Nest
// application is attached (`attach`: the NestFactory.create wrapping the server, or the `server.use`
// mounting its returned instance) wrap every Nest route. Counted: calls earlier in the body holding
// `attach`, and module-level calls before the statement that runs that body (a bootstrap call or
// `server.listen(port, callback)`). Calls in that body after `attached` (init/listen, or the mount)
// are not on the path to a Nest route; anything else that could reach the server stays partial.
function outerServer(server: import('ts-morph').VariableDeclaration, skip: Node | undefined, attach: CallExpression,
                     attached: Node | undefined, model: NestModel, mounted: { path?: string; ids: number[] }[]) {
  const file = attach.getSourceFile();
  const body = attach.getFirstAncestor(functionScope);
  const anchor = body && moduleStatement(attach);
  const name = server.getName();
  if (server.getSourceFile() !== file) return false;
  const uses: { call: CallExpression; same: boolean; mount?: string; handlers: Node[] }[] = [];
  for (const reference of file.getDescendantsOfKind(SyntaxKind.Identifier)) {
    // `{ server }` refers to the server through the property's value symbol.
    const shorthand = reference.getParentIfKind(SyntaxKind.ShorthandPropertyAssignment);
    const target = shorthand ? shorthand.getValueSymbol()?.getDeclarations()[0] : definition(reference);
    if (reference.getText() !== name || reference === server.getNameNode() || reference === skip || target !== server) continue;
    const access = member(reference.getParentIfKind(SyntaxKind.PropertyAccessExpression));
    const call = access?.getExpression() === reference ? access.getParentIfKind(SyntaxKind.CallExpression) : undefined;
    const method = call?.getExpression() === access ? access?.getName() : undefined;
    if (call === attach) continue;
    // http.createServer(server) only serves the Express app (node http/https).
    const parent = reference.getParent();
    if (Node.isCallExpression(parent) && parent.getArguments()[0] === reference &&
        ['http', 'https'].some(pkg => imported(parent.getExpression(), pkg) === 'createServer')) continue;
    if (!method || !call) {
      model.issue('outer server reference unresolved', reference);
      continue;
    }
    // Express settings and `use` return the server, so a fluent call on the result registers more.
    if (method !== 'listen' && member(call.getParentIfKind(SyntaxKind.PropertyAccessExpression))?.getExpression() === call) {
      model.issue(`outer server chained call unresolved: ${method}`, call);
    }
    if (outerInert.has(method)) continue;
    const where = call.getFirstAncestor(functionScope);
    const same = where === body;
    const before = same ? call.getStart() < attach.getStart() : !where && body ? !!anchor && moduleStatement(call)!.getEnd() <= anchor.getStart() :
      !where && call.getStart() < attach.getStart();
    if (same && !before && attached && call.getStart() >= attached.getEnd()) continue;
    if (!before) {
      model.issue(`outer server registration order unresolved: ${method}`, call);
      continue;
    }
    if (method !== 'use') {
      model.issue(`outer server call ${method}`, call);
      continue;
    }
    const args = call.getArguments();
    const mount = literal(args[0]);
    const first = value(args[0]);
    if (Node.isArrayLiteralExpression(first) || Node.isRegularExpressionLiteral(first) || args.length > 1 && Node.isNewExpression(first) ||
        mount && /[+*?()[\]{}]/.test(mount)) {
      model.issue('outer server.use path binding unresolved', call);
      continue;
    }
    if (mount === undefined && args.length > 1 && pathLike(args[0])) {
      model.issue('outer server.use path binding unresolved', call);
      continue;
    }
    const handlers = mount === undefined ? args : args.slice(1);
    // Express flattens array arguments into handlers.
    const flat = (nodes: Node[]): Node[] => nodes.flatMap(node => {
      const resolved = value(node);
      return Node.isArrayLiteralExpression(resolved) ? flat(resolved.getElements()) : [node];
    });
    const router = flat(handlers).find(routerLike);
    if (router) model.issue(`outer server sub-router unresolved: ${router.getText()}`, call);
    uses.push({ call, same, mount, handlers });
  }
  // Module-level calls run before the statement running `body`, so they precede calls inside it.
  uses.sort((a, b) => Number(a.same && !!body) - Number(b.same && !!body) || a.call.getStart() - b.call.getStart());
  for (const { call, same, mount, handlers } of uses) {
    const cond = conditional(call, same && body ? body : file);
    if (cond) model.issue('conditional outer server registration', call);
    // `use('/', ...)` is Express's root mount, the same as a path-less `use`.
    mounted.push({ path: mount === undefined || joinPath(mount) === '/' ? undefined : mount, ids: model.bind(handlers,
      'middleware', 'app', call, ['outer server', `${name}.use`, ...mount ? [JSON.stringify(mount)] : []], { conditional: cond }) });
  }
  return true;
}

// `server.use(await init())` (or a const holding it): the function creating the application returns
// its Express instance (`return app.getHttpAdapter().getInstance()`), mounted path-less on an outer
// Express server. Returns the mounting call, the server and the returned call chain.
function handlerAttach(bootstrap: Node | undefined, factory: CallExpression, calls: CallExpression[]) {
  if (!Node.isFunctionDeclaration(bootstrap) && !Node.isArrowFunction(bootstrap) && !Node.isFunctionExpression(bootstrap)) return;
  const body = bootstrap.getBody();
  const last = Node.isBlock(body) ? body.getStatements().at(-1) : undefined;
  const returns = body?.getDescendantsOfKind(SyntaxKind.ReturnStatement).filter(entry => entry.getFirstAncestor(functionScope) === bootstrap);
  if (!Node.isReturnStatement(last) || returns?.length !== 1) return;
  // Not through variables: `const expressApp = ...getInstance(); expressApp.use(a)` registers out of sight.
  const shallow = (node: Node | undefined): Node | undefined => Node.isParenthesizedExpression(node) || Node.isAsExpression(node) ||
    Node.isSatisfiesExpression(node) || Node.isNonNullExpression(node) || Node.isAwaitExpression(node) ? shallow(node.getExpression()) : node;
  const instance = shallow(last.getExpression());
  const access = Node.isCallExpression(instance) && !instance.getArguments().length ? member(instance.getExpression()) : undefined;
  const getter = access?.getName() === 'getInstance' ? shallow(access.getExpression()) : undefined;
  const adapter = Node.isCallExpression(getter) && !getter.getArguments().length ? member(getter.getExpression()) : undefined;
  if (adapter?.getName() !== 'getHttpAdapter' || value(adapter.getExpression()) !== factory) return;
  const target = Node.isFunctionDeclaration(bootstrap) ? bootstrap : bootstrap.getParentIfKind(SyntaxKind.VariableDeclaration);
  const invocations = calls.filter(call => definition(call.getExpression()) === target);
  const mount = invocations.length === 1 ? calls.find(call => member(call.getExpression())?.getName() === 'use' &&
    call.getArguments().length === 1 && shallow(call.getArguments()[0]) === invocations[0]) : undefined;
  const server = mount && expressServer(member(mount.getExpression())!.getExpression());
  if (server) return { mount: mount!, server, chain: new Set<Node>([instance!, getter!]) };
}

// Whether `call` runs unconditionally once: at module level, in a bootstrap function called once, or
// in the listen callback of the outer server.
function reached(call: Node, server: Node) {
  const fn = call.getFirstAncestor(functionScope);
  return !conditional(call, fn ?? call.getSourceFile()) &&
    (!fn || (Node.isFunctionDeclaration(fn) ? !!moduleStatement(call) : listenCallback(fn, server)));
}

// The callback of `server.listen(port, callback)` on the outer Express server, run once listening.
function listenCallback(fn: Node | undefined, server: Node | undefined) {
  const call = fn?.getParent();
  const access = Node.isCallExpression(call) ? member(call.getExpression()) : undefined;
  return !!server && Node.isCallExpression(call) && access?.getName() === 'listen' && call.getArguments().at(-1) === fn &&
    definition(access.getExpression()) === server && !conditional(call, call.getSourceFile());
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
  const hooks: Hooks = { early: [], post: [], late: [] };
  const hookEntries: HookEntry[] = [];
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
    // The startup metadata names the entry file. Every application created in a file the entry
    // reaches through imports may run in the same process (the entry itself, an imported helper
    // such as `startOps()` that creates and listens on its own application, module-level code);
    // factories elsewhere (seed or generator scripts, serverless handlers) belong to other
    // processes. Among the reachable ones (or among all applications when no entry file reaches
    // one) a single serving application wins over idle ones, such as an application created only
    // to read configuration and closed before the real one listens. When a reachable file may be
    // missing, factories outside the reachable set may run too, so they all count.
    let candidates = factories;
    for (const entries of applicationEntryPoints(projectRoot)) {
      const entryFiles = files.filter(file => entries.includes(normalizeEntry(relative(projectRoot, file.getFilePath()))));
      const reach = reachableFiles(entryFiles, files);
      const found = factories.filter(call => reach.files.has(call.getSourceFile()));
      if (!found.length) continue;
      if (!reach.unsure) candidates = found;
      break;
    }
    const selected = candidates.length === 1 ? candidates[0] : servingApplication(candidates);
    if (selected) {
      factory = selected;
      alternatives = [];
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
  let outer: import('ts-morph').VariableDeclaration | undefined;
  const fastify = Node.isNewExpression(adapter) ? fastifyAdapter(adapter.getExpression()) : undefined;
  if (third || Node.isNewExpression(adapter)) {
    if (adapterName !== 'ExpressAdapter') model.issue('custom or Fastify HTTP adapter', second ?? factory);
    if (Node.isNewExpression(adapter) && fastify) {
      fastifyHooks(adapter, fastify, second!, model, hookEntries);
    } else if (Node.isNewExpression(adapter)) {
      const instance = adapter.getArguments()[0];
      outer = adapterName === 'ExpressAdapter' && second === adapter && adapter.getArguments().length === 1 ?
        expressServer(instance) : undefined;
      // A separately constructed adapter may already have middleware on its instance. Nest registers
      // its routes only after `init` yields, so the server's later `use` calls count as attached
      // after an awaited init/listen only.
      const attached = outer && calls.find(call => call.getSourceFile() === factory.getSourceFile() && call.getStart() > factory.getStart() &&
        ['init', 'listen'].includes(member(call.getExpression())?.getName() ?? '') && Node.isAwaitExpression(call.getParent()) &&
        call.getFirstAncestor(functionScope) === factory.getFirstAncestor(functionScope) &&
        value(member(call.getExpression())!.getExpression()) === factory);
      if (outer ? !outerServer(outer, instance, factory, attached, model, mounted) :
          instance || second !== adapter && !adapter.getAncestors().some(ancestor => ancestor === second)) {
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
  // The application mounted on an outer Express server through its returned instance.
  const handler = !Node.isNewExpression(adapter) && !third ? handlerAttach(bootstrap, factory, calls) : undefined;
  const mountReached = handler && reached(handler.mount, handler.server);
  if (mountReached) outerServer(handler.server, undefined, handler.mount, handler.mount, model, mounted);
  else if (handler) model.issue('outer server attach point unresolved', handler.mount);
  if (Node.isFunctionDeclaration(bootstrap)) {
    const invocations = calls.filter(call => definition(call.getExpression()) === bootstrap);
    if (invocations.length !== 1 || conditional(invocations[0], invocations[0].getSourceFile()) && !mountReached) {
      model.issue('bootstrap execution unresolved', factory);
    }
  } else if (!Node.isSourceFile(body) && !listenCallback(bootstrap, outer) && !mountReached) model.issue('bootstrap execution unresolved', factory);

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
      let parent = reference.getParent();
      if (Node.isPropertyAccessExpression(parent) && parent.getNameNode() === reference ||
          (Node.isVariableDeclaration(parent) || Node.isParameterDeclaration(parent)) && parent.getNameNode() === reference ||
          !isApp(reference) && !(Node.isShorthandPropertyAssignment(parent) &&
            parent.getValueSymbol()?.getDeclarations().some(decl => Node.isVariableDeclaration(decl) || Node.isParameterDeclaration(decl) ?
              isApp(decl.getNameNode()) || decl === variable && !!variable : false))) continue;
      // `(app as NestFastifyApplication).getHttpAdapter()` calls a method on the application.
      const use = unwrapUp(reference);
      if (use !== reference) parent = use.getParent()!;
      const called = Node.isPropertyAccessExpression(parent) && parent.getExpression() === use &&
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
    // The Fastify instance behind the application: `app.getHttpAdapter().getInstance()`, a const
    // holding it, or the result of an instance method that returns it.
    const fastifyInstance = (node: Node, seen = new Set<Node>()): boolean => {
      const call = value(node);
      const access = Node.isCallExpression(call) ? member(call.getExpression()) : undefined;
      if (!access || seen.has(call!)) return false;
      seen.add(call!);
      if (access.getName() !== 'getInstance') return instanceMethods.has(access.getName()) && fastifyInstance(access.getExpression(), seen);
      const inner = value(access.getExpression());
      const adapterAccess = Node.isCallExpression(inner) ? member(inner.getExpression()) : undefined;
      return !(call as CallExpression).getArguments().length && adapterAccess?.getName() === 'getHttpAdapter' &&
        !(inner as CallExpression).getArguments().length && appLike(adapterAccess.getExpression());
    };
    // Every use of `app.getHttpAdapter().getInstance()` must be a const alias or a call of an
    // instance method that returns the instance; anything else may change the server out of sight.
    const instanceUses = (adapterCall: CallExpression) => {
      const access = unwrapUp(adapterCall).getParent();
      const getInstance = access?.getParent();
      if (!Node.isPropertyAccessExpression(access) || access.getName() !== 'getInstance' || !Node.isCallExpression(getInstance) ||
          getInstance.getExpression() !== access || getInstance.getArguments().length || adapterCall.getArguments().length) {
        model.issue('unrecognized app call getHttpAdapter', adapterCall);
        return;
      }
      const follow = (node: Node, seen: Set<Node>) => {
        const use = unwrapUp(node);
        const parent = use.getParent();
        if (Node.isExpressionStatement(parent)) return;
        const name = Node.isVariableDeclaration(parent) && parent.getInitializer() === use &&
          parent.getVariableStatement()?.getDeclarationKind() === 'const' ? parent.getNameNode() : undefined;
        if (Node.isIdentifier(name)) {
          if (seen.has(name)) return;
          seen.add(name);
          for (const reference of name.findReferencesAsNodes()) if (reference !== name) follow(reference, seen);
          return;
        }
        const call = parent?.getParent();
        if (Node.isPropertyAccessExpression(parent) && parent.getExpression() === use && Node.isCallExpression(call) &&
            call.getExpression() === parent) {
          if (instanceMethods.has(parent.getName())) follow(call, seen);
          else model.issue(parent.getName() === 'register' ? 'Fastify plugin registration unresolved' :
            `Fastify instance call ${parent.getName()} unresolved`, call);
          return;
        }
        model.issue('Fastify instance use unresolved', use);
      };
      follow(getInstance, new Set());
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
      if (handler?.chain.has(call)) continue;
      // `setupApp(app, register(app))` runs register first; the walk visits the outer call first.
      const ancestors = call.getAncestors();
      if (involves(call) && ancestors.slice(0, ancestors.indexOf(boundary as never)).some(ancestor => Node.isCallExpression(ancestor) &&
          ancestor.getArguments().some(arg => arg === call || ancestors.includes(arg)) && involves(ancestor))) {
        model.issue('application call order unresolved', call);
      }
      const access = member(call.getExpression());
      // Hooks on the Fastify instance after NestFactory.create. Other instance methods are
      // checked where the instance is obtained (instanceUses).
      if (fastify && access && fastifyInstance(access.getExpression())) {
        const method = access.getName();
        if (method === 'addHook' && initialized) model.issue('application registration after listen/init: addHook', call);
        else if (method === 'addHook') {
          const entry = hookEntry(call, outer || conditional(call, boundary), model);
          if (entry) hookEntries.push({ ...entry, call, post: true, direct: boundary === body && !outer });
        } else if (method === 'setErrorHandler' || method === 'setNotFoundHandler') {
          model.notes.add('# not shown: Fastify error and not-found handlers (error path)');
        }
        continue;
      }
      const receiver = access && appCall(access.getExpression());
      // On Fastify, getHttpAdapter() results are checked by instanceUses.
      const receiverName = receiver && member(receiver.getExpression())!.getName();
      if (receiver && !appLike(access.getExpression()) && !otherResults.has(receiverName!) && !(fastify && receiverName === 'getHttpAdapter')) {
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
      } else if (name === 'getHttpAdapter' && fastify) instanceUses(call);
      else if (name === 'useGlobalFilters') model.notes.add('# not shown: exception filters (error path)');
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
    // Fastify runs onRequest, preParsing, preValidation and preHandler hooks in that order and,
    // within a hook, in registration order: hooks added before NestFactory.create, then enableCors
    // and hooks added after it in call order, then @fastify/cors from the cors option (registered
    // at init). Call order is source order only when every call is a statement of the bootstrap
    // body itself; otherwise a stage with several post-create entries stays partial.
    // An unresolved CORS hook name stays with onRequest, reported partial by corsHook.
    const optionStage = corsOption !== undefined ? corsHook(value(optionCors), model, optionCors!) ?? -1 : undefined;
    for (const { id, call, direct, stage } of fastifyCors) hookEntries.push({ id, stage: stage ?? -1, call, post: true, direct, cors: true });
    const frame = (node: Node) => node.getFirstAncestor(parent => functionScope(parent));
    const stageIds = (stage: number) => {
      const post = hookEntries.filter(entry => entry.post && entry.stage === stage);
      if (post.length > 1) {
        if (post.every(({ call, direct }) => direct && call.getSourceFile() === factory.getSourceFile() && frame(call) === frame(factory))) {
          post.sort((a, b) => a.call.getEnd() - b.call.getEnd());
        } else {
          model.issue(post.some(entry => entry.cors) ? 'Fastify CORS order relative to hooks unresolved' :
            'Fastify hook order after NestFactory.create unresolved', factory);
          // The listed order of these rows is not known: mark each one.
          for (const { id } of post) {
            const layer = model.layers[id];
            if (layer && !layer.flags?.includes('unordered')) layer.flags = [...layer.flags ?? [], 'unordered'];
          }
        }
      }
      return [...hookEntries.filter(entry => !entry.post && entry.stage === stage && stage >= 0), ...post].map(({ id }) => id)
        .concat(optionStage === stage ? [corsOption!] : []);
    };
    hooks.early.push(...hookEntries.filter(entry => !entry.post && entry.stage < 0).map(({ id }) => id));
    hooks.post.push(...stageIds(-1));
    hooks.late.push(...lateHooks.flatMap((_, stage) => stageIds(stage)));
  } else if (corsOption !== undefined) mounted.push({ ids: [corsOption] });
  return { root, globals, mounted, hooks, excludes, prefix, prefixSite, versioning, defaultVersion, versionPrefix, uriVersioning };
}

export type NestApplication = ReturnType<typeof nestApplication>;
