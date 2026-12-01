import { Node, SyntaxKind, type CallExpression, type SourceFile } from 'ts-morph';
import { array, common, conditional, core, definition, imported, literal, member, opaqueObject, prop, value } from './NestSyntax';
import { NestModel, type Enhancer } from './NestModel';

const globalKinds: Record<string, Enhancer> = { useGlobalGuards: 'guard', useGlobalInterceptors: 'interceptor', useGlobalPipes: 'pipe' };
const inertCalls = new Set(['get', 'select', 'getUrl', 'useLogger',
  'flushLogs', 'enableShutdownHooks', 'connectMicroservice', 'startAllMicroservices', 'startAllMicroservicesAsync', 'setViewEngine', 'setBaseViewsDir']);

export function nestApplication(files: SourceFile[], model: NestModel) {
  const calls = files.flatMap(file => file.getDescendantsOfKind(SyntaxKind.CallExpression));
  const factories = calls.filter(call => {
    const access = member(call.getExpression());
    return access?.getName() === 'create' && core(access.getExpression()) === 'NestFactory';
  });
  const globals: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
  const excludes: Node[] = [];
  const mounted: { path?: string; ids: number[] }[] = [];
  let prefix = '';
  let prefixSite: Node | undefined;
  let versioning: Node | undefined;
  let defaultVersion: Node | undefined;
  let uriVersioning = false;
  let versionPrefix = 'v';
  const factory = factories[0];
  if (!factory) {
    model.issue('NestFactory.create unresolved', files.find(file => /\/main\.[^/]+$/.test(file.getFilePath())) ?? files[0] ?? { file: 'package.json', line: 1 });
    return { globals, mounted, excludes, prefix, prefixSite, versioning, defaultVersion, versionPrefix, uriVersioning };
  }
  if (factories.length > 1) model.issue('multiple Nest applications', factories[1]);
  const [root, second, third] = factory.getArguments();
  const adapter = value(second);
  const adapterName = Node.isNewExpression(adapter) && imported(adapter.getExpression(), '@nestjs/platform-express');
  if (third || Node.isNewExpression(adapter)) {
    if (adapterName !== 'ExpressAdapter') model.issue('custom or Fastify HTTP adapter', second ?? factory);
  }
  const options = value(third ?? (Node.isNewExpression(adapter) ? undefined : second));
  if (options && options.getKind() !== SyntaxKind.UndefinedKeyword && options.getText() !== 'undefined') {
    if (opaqueObject(options)) model.issue('application options unresolved', options);
    const cors = prop(options, 'cors');
    const enable = value(cors);
    if (enable?.getKind() === SyntaxKind.TrueKeyword || Node.isObjectLiteralExpression(enable) ||
        Node.isArrowFunction(enable) || Node.isFunctionExpression(enable)) {
      mounted.push({ ids: [model.add({ ...model.site(cors!.getParent() ?? cors!), scope: 'app', kind: 'middleware',
        name: 'cors', via: [`app option cors: ${cors!.getText()}`] })] });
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
  for (const call of calls.filter(call => call.getSourceFile() === factory.getSourceFile()
      && call.getStart() > factory.getStart())) {
    const access = member(call.getExpression());
    if (!access || !onApp(access.getExpression())) {
      for (const arg of call.getArguments()) {
        if (!onApp(arg)) continue;
        const callee = member(call.getExpression());
        if (callee && ['createDocument', 'setup'].includes(callee.getName()) &&
            imported(callee.getExpression(), '@nestjs/swagger') === 'SwaggerModule') continue;
        model.issue('application passed to unresolved call', call);
      }
      continue;
    }
    const name = access.getName();
    const args = call.getArguments();
    if (inertCalls.has(name)) continue;
    if (name === 'listen' || name === 'init') {
      if (conditional(call, body)) model.issue('conditional application initialization', call);
      initialized = true;
      continue;
    }
    if (initialized) {
      model.issue(`application registration after listen/init: ${name}`, call);
      continue;
    }
    const cond = conditional(call, body);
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
      const options = value(args[0]);
      const type = value(prop(options, 'type'));
      const uri = Node.isPropertyAccessExpression(type) && type.getName() === 'URI' &&
        common(type.getExpression()) === 'VersioningType' || type?.getText() === '0';
      uriVersioning = !!uri;
      if (!uri || !options || opaqueObject(options) || cond) model.issue('URI versioning configuration unresolved', call);
      const prefixOption = value(prop(options, 'prefix'));
      versionPrefix = prefixOption?.getKind() === SyntaxKind.FalseKeyword ? '' : literal(prefixOption) ?? 'v';
      if (prefixOption && prefixOption.getKind() !== SyntaxKind.FalseKeyword && literal(prefixOption) === undefined) {
        model.issue('version prefix unresolved', prefixOption);
        versionPrefix = '<?>';
      }
      defaultVersion = prop(options, 'defaultVersion');
    } else if (name === 'enableCors') {
      mounted.push({ ids: [model.add({ ...model.site(call), scope: 'app', kind: 'middleware', name: 'cors',
        call: args.length ? `(${args.map(arg => arg.getText()).join(', ')})` : undefined, via: ['enableCors'],
        flags: cond ? ['cond'] : undefined })] });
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
  return { root, globals, mounted, excludes, prefix, prefixSite, versioning, defaultVersion, versionPrefix, uriVersioning };
}

export type NestApplication = ReturnType<typeof nestApplication>;
