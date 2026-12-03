import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Node, SyntaxKind, type CallExpression, type SourceFile } from 'ts-morph';
import { array, common, conditional, core, definition, functionScope, imported, literal, localFunction, member, opaqueObject, prop,
  value } from './NestSyntax';
import { classValue, NestModel, type Enhancer } from './NestModel';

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
// on the instance reaches listen(), the instance is passed to a project helper that listens on it on
// every path (helperListens), or the instance is returned or exported; 'idle' only when the
// factory takes the module and at most a readable options object and every use of the instance is a
// direct call that cannot serve: get(), select() or resolve() (their results are providers), or
// init(), close(), useLogger() or enableShutdownHooks() as a statement of its own; undefined (not
// decided) for anything else. An application closed unconditionally in the function that creates it
// (see the `legacy` note below) is idle too. The modules of an idle application are never walked, so
// an unresolved import in its module tree does not matter.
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
// Whether a call the application is passed to may make it listen. A project function
// (`configureApp(app)`, `await setup(app)`) may when its body calls listen() or passes one of its
// parameters on to a call that may; SwaggerModule.createDocument only reads the routes; any other
// function may do anything with it. Passing the application to a helper is not by itself evidence
// that it serves; a helper that listens on every path is (helperListens).
function helperMayListen(call: CallExpression, seen: ReadonlySet<Node> = new Set()): boolean {
  const target = call.getExpression();
  const access = member(target);
  if (access?.getName() === 'createDocument' && imported(access.getExpression(), '@nestjs/swagger') === 'SwaggerModule') return false;
  const helper = Node.isIdentifier(target) || Node.isPropertyAccessExpression(target) ? localFunction(target) : undefined;
  if (!helper) return true;
  if (seen.has(helper) || seen.size > 8) return true;
  const path = new Set(seen).add(helper);
  const params: Node[] = helper.getParameters();
  return helper.getDescendantsOfKind(SyntaxKind.CallExpression).some(inner => member(inner.getExpression())?.getName() === 'listen' ||
    inner.getArguments().some(arg => params.includes(definition(value(arg)) as Node)) && helperMayListen(inner, path));
}
// Whether every path through `node` (a function body, statement or expression) that completes
// normally makes a call `listens` accepts: a listen as a statement or an operand that always
// runs, both branches of a conditional expression or of an if/else, or a finally block. A path
// that leaves early (a return or throw before the call, a catch block without it) does not.
// Function expressions are not evaluated where they are written.
function everyPath(node: Node | undefined, listens: (call: CallExpression) => boolean): boolean {
  const expression = (entry: Node | undefined): boolean => {
    if (!entry) return false;
    if (wrapped(entry) || Node.isAwaitExpression(entry) || Node.isVoidExpression(entry)) {
      return expression((entry as { getExpression(): Node }).getExpression());
    }
    if (Node.isConditionalExpression(entry)) {
      return expression(entry.getCondition()) || expression(entry.getWhenTrue()) && expression(entry.getWhenFalse());
    }
    if (Node.isBinaryExpression(entry)) {
      const short = [SyntaxKind.AmpersandAmpersandToken, SyntaxKind.BarBarToken, SyntaxKind.QuestionQuestionToken]
        .includes(entry.getOperatorToken().getKind());
      return expression(entry.getLeft()) || !short && expression(entry.getRight());
    }
    if (Node.isCallExpression(entry)) {
      if (entry.hasQuestionDotToken()) return false;
      if (listens(entry)) return true;
      const callee = entry.getExpression();
      return Node.isPropertyAccessExpression(callee) && !callee.hasQuestionDotToken() && expression(callee.getExpression()) ||
        entry.getArguments().some(arg => expression(arg));
    }
    return false;
  };
  const exits = (statement: Node) => {
    const frame = statement.getFirstAncestor(parent => functionScope(parent));
    return [...statement.getDescendantsOfKind(SyntaxKind.ReturnStatement), ...statement.getDescendantsOfKind(SyntaxKind.ThrowStatement)]
      .some(exit => exit.getFirstAncestor(parent => functionScope(parent)) === frame) ||
      Node.isReturnStatement(statement) || Node.isThrowStatement(statement);
  };
  const list = (statements: Node[]) => {
    for (const statement of statements) {
      if (always(statement)) return true;
      if (exits(statement)) return false;
    }
    return false;
  };
  const always = (statement: Node): boolean => {
    if (Node.isExpressionStatement(statement) || Node.isReturnStatement(statement)) return expression(statement.getExpression());
    if (Node.isVariableStatement(statement)) return statement.getDeclarations().some(decl => expression(decl.getInitializer()));
    if (Node.isBlock(statement)) return list(statement.getStatements());
    if (Node.isIfStatement(statement)) {
      const otherwise = statement.getElseStatement();
      return expression(statement.getExpression()) || !!otherwise && always(statement.getThenStatement()) && always(otherwise);
    }
    if (Node.isTryStatement(statement)) {
      const handler = statement.getCatchClause()?.getBlock();
      const final = statement.getFinallyBlock();
      return !!final && always(final) || always(statement.getTryBlock()) && (!handler || always(handler));
    }
    return false;
  };
  if (!node) return false;
  return Node.isBlock(node) ? list(node.getStatements()) : Node.isStatement(node) ? always(node) : expression(node);
}
// Whether the project helper `call` invokes makes the application it receives as argument
// `position` listen on every path (see everyPath): its listen is the bootstrap's listen, as if it
// were written at the call. The listen must be on the parameter itself or on a fluent application
// call on it (`app.enableCors().listen(port)`), or come from a nested helper that receives the
// parameter and always listens. A listen on a provider (`app.get(Server).listen(port)`) is another server.
function helperListens(call: CallExpression, position: number, seen: ReadonlySet<Node> = new Set()): boolean {
  const target = call.getExpression();
  const helper = Node.isIdentifier(target) || Node.isPropertyAccessExpression(target) ? localFunction(target) : undefined;
  if (!helper || seen.has(helper) || seen.size > 8 || !Node.isArrowFunction(helper) && helper.isGenerator()) return false;
  const params = helper.getParameters();
  const parameter = params[position];
  if (!parameter || !Node.isIdentifier(parameter.getNameNode()) || params.slice(0, position + 1).some(param => param.isRestParameter()) ||
      call.getArguments().slice(0, position).some(arg => Node.isSpreadElement(arg))) return false;
  const path = new Set(seen).add(helper);
  const isParameter = (node: Node) => definition(value(node)) === parameter;
  const onParameter = (node: Node): boolean => {
    if (isParameter(node)) return true;
    const inner = value(node);
    const access = Node.isCallExpression(inner) ? member(inner.getExpression()) : undefined;
    return !!access && listenReceivers.has(access.getName()) && onParameter(access.getExpression());
  };
  return everyPath(helper.getBody(), inner => {
    const access = member(inner.getExpression());
    if (access?.getName() === 'listen') return onParameter(access.getExpression());
    const index = inner.getArguments().findIndex(arg => isParameter(arg));
    return index >= 0 && helperListens(inner, index, path);
  });
}
// `legacy` keeps the selection rules from before setup helpers were followed: any use of the
// instance as a call argument leaves its role undecided. Otherwise an application closed by an
// unconditional `close()` statement in the function that creates it, never listening (directly, or
// in a project helper it is passed to) and never escaping, is idle whatever helpers or documents
// (SwaggerModule.createDocument) it was passed to: a script that builds an OpenAPI document,
// seeds data or runs a command.
function servingRole(factory: CallExpression, legacy = false): 'serving' | 'idle' | undefined {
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
  const adapterFree = !third && (!second || Node.isObjectLiteralExpression(options) && !opaqueObject(options));
  let idle = adapterFree;
  let serving = false;
  // A listener reached through a provider or another value obtained from the application.
  let derived = false;
  // An unconditional close() statement; a use that may listen out of sight (a project helper that
  // may listen, or any use other than a method call or a call argument).
  let closed = false;
  let escaped = false;
  const scope = factory.getFirstAncestor(parent => functionScope(parent));
  const scopeBody: Node = (scope as { getBody?: () => Node | undefined } | undefined)?.getBody?.() ?? factory.getSourceFile();
  // Runs on every path through the creating function: not conditional, or in the finally block of
  // an unconditional try statement.
  const always = (call: Node): boolean => {
    const block = call.getFirstAncestor(parent => parent === scopeBody || Node.isBlock(parent) &&
      (parent.getParentIfKind(SyntaxKind.TryStatement)?.getFinallyBlock() === parent));
    if (!block || block === scopeBody) return !conditional(call, scopeBody);
    return !conditional(call, block) && always(block.getParent()!);
  };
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
      const call = use.getParent();
      const position = Node.isCallExpression(call) ? call.getArguments().indexOf(use as never) : -1;
      // A helper that listens on every path is the bootstrap's listen, wherever it is called (as a
      // listen written in the creating function counts wherever it is).
      if (!legacy && position >= 0 && helperListens(call as CallExpression, position)) {
        serving = true;
        continue;
      }
      if (position < 0 || helperMayListen(call as CallExpression)) escaped = true;
      continue;
    }
    if (readsOnly.has(methodName)) {
      if (listensThrough(chainEnd(chain.at(-1)!.call))) derived = true;
      continue;
    }
    const statement = Node.isExpressionStatement(chainEnd(first).getParent());
    if (methodName === 'close' && chain.length === 1 && statement && first.getFirstAncestor(parent => functionScope(parent)) === scope &&
        always(first)) closed = true;
    if (!lifecycleOnly.has(methodName) || !statement) idle = false;
  }
  if (derived) return;
  if (serving) return 'serving';
  if (idle) return 'idle';
  return !legacy && adapterFree && closed && !escaped ? 'idle' : undefined;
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
// `legacy` selects with the rules from before setup helpers were followed (see servingRole).
function servingApplication(list: CallExpression[], legacy = false) {
  const roles = new Map(list.map(call => [call, servingRole(call, legacy)]));
  const live = list.filter(call => roles.get(call) !== 'idle');
  return live.length === 1 && roles.get(live[0]) === 'serving' ? live[0] : undefined;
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
    let selected = candidates.length === 1 ? candidates[0] : servingApplication(candidates);
    // Never lose the application the earlier rules picked: when they decide and the current ones do
    // not, keep their choice and say so.
    if (!selected && candidates.length > 1) {
      selected = servingApplication(candidates, true);
      if (selected) model.issue('serving application chosen by listen evidence only', selected);
    }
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
  const fastify = Node.isNewExpression(adapter) ? fastifyAdapter(adapter.getExpression()) : undefined;
  if (third || Node.isNewExpression(adapter)) {
    if (adapterName !== 'ExpressAdapter') model.issue('custom or Fastify HTTP adapter', second ?? factory);
    if (Node.isNewExpression(adapter) && fastify) {
      fastifyHooks(adapter, fastify, second!, model, hookEntries);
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
  // Walks application calls in source order. A project setup helper that receives the
  // application (`setupApp(app)`, `await setupApp(app)`, `void setupApp(app, opts)`, imported,
  // re-exported or through a namespace import) is walked in place with its parameter standing for
  // the application; `outer` marks a helper invoked conditionally. `bound` maps the parameters of
  // the helpers being walked to the arguments of their calls (`opts` to `{ renderer: PageRenderer }`).
  const walk = (list: CallExpression[], isApp: (node: Node) => boolean, boundary: Node, outer: boolean, helpers: Set<Node>,
                bound: Map<Node, Node> = new Map()) => {
    // The value an expression has through the helper parameters it reads: `opts.renderer` with
    // `opts` bound to `{ renderer: PageRenderer }` is `PageRenderer`, as is a destructured
    // `{ renderer }` parameter. Undefined when it reads a parameter that is not bound to a readable
    // value; the expression's own value when it reads none.
    const through = (node: Node | undefined, depth = 0): Node | undefined => {
      const resolved = value(node);
      if (!resolved || depth > 16 || !bound.size) return resolved;
      const decl = Node.isIdentifier(resolved) ? definition(resolved) : undefined;
      if (decl && bound.has(decl)) return through(bound.get(decl), depth + 1);
      if (Node.isBindingElement(decl) && !decl.getDotDotDotToken() && Node.isObjectBindingPattern(decl.getParent())) {
        const param = decl.getParent()!.getParent();
        if (param && bound.has(param)) {
          const key = decl.getPropertyNameNode()?.getText() ?? decl.getName();
          const object = through(bound.get(param), depth + 1);
          return Node.isObjectLiteralExpression(object) && !opaqueObject(object) ? through(prop(object, key), depth + 1) : undefined;
        }
      }
      if (Node.isPropertyAccessExpression(resolved)) {
        const receiver = value(resolved.getExpression());
        const target = Node.isIdentifier(receiver) ? definition(receiver) : undefined;
        if (receiver !== resolved.getExpression() || target && (bound.has(target) || Node.isBindingElement(target))) {
          const object = through(resolved.getExpression(), depth + 1);
          if (object === receiver) return resolved;
          return Node.isObjectLiteralExpression(object) && !opaqueObject(object) ? through(prop(object, resolved.getName()), depth + 1) : undefined;
        }
      }
      return resolved;
    };
    // A call argument with helper parameters replaced by the values bound to them.
    const argument = (node: Node) => {
      if (!bound.size || Node.isSpreadElement(node)) return node;
      const resolved = through(node);
      return resolved && resolved !== value(node) ? resolved : node;
    };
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
    // `app.use(app.get(PageRenderer).middleware())`: the middleware a provider's method returns.
    // One layer named after the provider class and method; partial unless the method is a project
    // method that returns a function expression.
    const providerMiddleware = (node: Node, site: CallExpression, via: string[], cond: boolean): number[] | undefined => {
      const resolved = value(node);
      const method = Node.isCallExpression(resolved) ? member(resolved.getExpression()) : undefined;
      const getter = method && value(method.getExpression());
      const getAccess = Node.isCallExpression(getter) ? member(getter.getExpression()) : undefined;
      if (!method || !getAccess || getAccess.getName() !== 'get' || !appLike(getAccess.getExpression())) return;
      const [tokenNode] = (getter as CallExpression).getArguments();
      const token = tokenNode && through(tokenNode);
      const provider = token && classValue(token);
      const local = provider && !provider.getSourceFile().isDeclarationFile() &&
        !/[\\/]node_modules[\\/]/.test(provider.getSourceFile().getFilePath()) ? provider : undefined;
      const decl = local?.getInstanceMethod(method.getName());
      const body = decl?.getBody();
      const returns = Node.isBlock(body) ? body.getDescendantsOfKind(SyntaxKind.ReturnStatement)
        .filter(statement => statement.getFirstAncestor(parent => functionScope(parent)) === decl) : [];
      const fn = (expression: Node | undefined) => Node.isArrowFunction(value(expression)) || Node.isFunctionExpression(value(expression));
      const ok = !!decl && !decl.isAsync() && returns.length > 0 && returns.every(statement => fn(statement.getExpression()));
      const named = (entry: Node | undefined) => Node.isIdentifier(entry) || Node.isPropertyAccessExpression(entry) ? entry.getText() : undefined;
      const tokenName = local?.getName() ?? named(token) ?? named(tokenNode) ?? '?';
      const defSite = decl ? model.site(decl) : undefined;
      const args = (resolved as CallExpression).getArguments().map(arg => arg.getText()).join(', ');
      const id = model.add({ ...model.site(site), kind: 'middleware', scope: 'app', name: `${tokenName}.${method.getName()}`,
        call: `(${args})`, def: defSite && [defSite.file, defSite.line], via: [...via, `app.get(${tokenName})`],
        flags: cond ? ['cond'] : undefined });
      if (!ok) model.issue(decl ? 'middleware factory result unresolved' : 'middleware provider unresolved', resolved!);
      return [id];
    };
    // A listen inside branches that all listen (`await (host ? app.listen(port, host) : app.listen(port))`,
    // an if/else with a listen in both branches) runs on every path: the outermost if statement or
    // conditional expression around it must itself run unconditionally and listen on every path.
    const listensAlways = (call: CallExpression, within: Node) => {
      const branches = call.getAncestors().slice(0, call.getAncestors().indexOf(within as never))
        .filter(ancestor => Node.isIfStatement(ancestor) || Node.isConditionalExpression(ancestor));
      const top = branches.at(-1);
      return !!top && !conditional(top, within) && everyPath(top, inner => {
        const access = member(inner.getExpression());
        return access?.getName() === 'listen' && appLike(access.getExpression());
      });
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
        const target = call.getExpression();
        const label = Node.isIdentifier(target) || Node.isPropertyAccessExpression(target) ? target.getText() : 'call';
        // A function of the project, named directly or through a namespace import (`setup.configureApp(app)`).
        const namespaced = Node.isPropertyAccessExpression(target) &&
          Node.isNamespaceImport(target.getExpression().getSymbol()?.getDeclarations()[0]);
        const helper = Node.isIdentifier(target) || namespaced ? localFunction(target) : undefined;
        const helperBody = helper?.getBody();
        const parameter = helper?.getParameters()[positions[0]];
        // An async helper runs synchronously up to its first await; the caller continues from there
        // unless it awaits the helper, so later registrations may follow listen().
        const awaited = Node.isAwaitExpression(unwrapUp(call).getParent());
        if (!helper || !Node.isBlock(helperBody) || positions.length > 1 || !parameter || helpers.has(helper) || helpers.size > 8 ||
            !Node.isIdentifier(parameter.getNameNode()) || parameter.isRestParameter() ||
            !Node.isArrowFunction(helper) && helper.isGenerator() ||
            helper.getParameters().slice(0, positions[0]).some(param => param.isRestParameter()) ||
            call.getArguments().slice(0, positions[0]).some(arg => Node.isSpreadElement(arg))) {
          model.issue(`application passed to unresolved helper ${label}`, call);
          continue;
        }
        // Default parameter values run when the helper is called and are not walked.
        const defaults = helper.getParameters().find(param => param.getDescendantsOfKind(SyntaxKind.CallExpression).length);
        if (defaults) model.issue('setup helper parameter default unresolved', defaults);
        // Registrations inside a conditionally invoked helper are reported as conditional at their sites.
        // The call itself is reported only when the helper registers something (not a helper that only
        // builds or serves an API document).
        const cond = outer || conditional(call, boundary);
        const state = () => JSON.stringify([model.layers.length, model.issues.length, mounted.length,
          Object.values(globals).map(list => list.length), hookEntries.length, fastifyCors.length,
          prefixSite?.getStart(), versioning?.getStart(), initialized]);
        const before = state();
        const issueAt = model.issues.length;
        // Registrations after an early return or throw in the helper run only on some paths.
        const inner = helperBody.getDescendantsOfKind(SyntaxKind.CallExpression);
        const early = afterExit(helperBody, helper, inner);
        // The helper suspends at the first await to complete its operand: a call that finishes
        // before that point (`await app.listen(port)` calls listen first) runs synchronously.
        const suspends = (node: Node) => Node.isAwaitExpression(node) ? node.getEnd() :
          (node as import('ts-morph').ForOfStatement).getExpression().getEnd();
        const awaits = helper.isAsync() && !awaited ? helperBody.getDescendants().filter(node =>
          (Node.isAwaitExpression(node) || Node.isForOfStatement(node) && node.isAwaited()) &&
          node.getFirstAncestor(parent => functionScope(parent)) === helper)
          .sort((a, b) => suspends(a) - suspends(b)) : [];
        // An await in the other branch of an if/else or conditional expression never runs before the call.
        const exclusive = (a: Node, b: Node) => {
          const shared = a.getAncestors().find(ancestor => b.getAncestors().includes(ancestor));
          const side = (node: Node) => node.getAncestors().find(ancestor => ancestor.getParent() === shared);
          return Node.isIfStatement(shared) && [side(a), side(b)].every(branch => branch &&
              (branch === shared.getThenStatement() || branch === shared.getElseStatement())) && side(a) !== side(b) ||
            Node.isConditionalExpression(shared) && [side(a), side(b)].every(branch => branch &&
              (branch === shared.getWhenTrue() || branch === shared.getWhenFalse())) && side(a) !== side(b);
        };
        const suspendedBefore = (entry: Node) => awaits.find(node => suspends(node) < entry.getEnd() && !exclusive(node, entry));
        const late = inner.filter(entry => suspendedBefore(entry));
        const firstAwait = late.length ? suspendedBefore(late[0]) : undefined;
        if (late.length) model.issue(`application setup after await in unawaited async helper ${label}`, firstAwait!);
        const isParameter = (node: Node) => definition(value(node)) === parameter;
        // The other parameters are bound to this call's arguments (read through the caller's bindings).
        const params = new Map(bound);
        const args = call.getArguments();
        // A spread argument shifts every later argument by an unknown count: the parameters at and after
        // it stay unbound (unresolved).
        const spread = args.findIndex(arg => Node.isSpreadElement(arg));
        for (const [index, param] of helper.getParameters().entries()) {
          if (spread >= 0 && index >= spread) break;
          if (index !== positions[0] && args[index]) params.set(param, argument(args[index]));
        }
        const nested = new Set(helpers).add(helper);
        walk(inner.filter(entry => !early.includes(entry) && !late.includes(entry)), isParameter, helperBody, cond, nested, params);
        walk(inner.filter(entry => early.includes(entry) || late.includes(entry)), isParameter, helperBody, true, nested, params);
        if (!outer && cond && state() !== before) {
          const count = model.issues.length;
          model.issue(`conditional call of setup helper ${label}`, call);
          if (model.issues.length > count) model.issues.splice(issueAt, 0, model.issues.pop()!);
        }
        continue;
      }
      const name = access.getName();
      const args = call.getArguments().map(argument);
      if (inertCalls.has(name)) continue;
      if (name === 'listen' || name === 'init') {
        if (outer || conditional(call, boundary) && !(name === 'listen' && listensAlways(call, boundary))) {
          model.issue('conditional application initialization', call);
        }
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
        const path = literal(args[0]);
        // Express mounts '/' (and '' or '/*') at every request path.
        const atRoot = path !== undefined && ['', '/', '/*'].includes(path);
        const mount = atRoot ? undefined : path;
        const first = value(args[0]);
        if (Node.isArrayLiteralExpression(first) && first.getElements().some(element => literal(element) !== undefined) ||
            Node.isRegularExpressionLiteral(first) || mount && /[+*?()[\]{}]/.test(mount)) {
          model.issue('app.use path binding unresolved', call);
        } else {
          const via = ['app.use', ...path ? [JSON.stringify(path)] : []];
          const ids = (path === undefined ? args : args.slice(1)).flatMap(arg =>
            providerMiddleware(arg, call, via, cond) ?? model.bind([arg], 'middleware', 'app', call, via, { conditional: cond }));
          mounted.push({ path: mount, ids });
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
