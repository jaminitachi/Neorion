const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const cli = path.resolve(__dirname, '../../neorion/dist/neorion.cjs');
const fixture = path.join(__dirname, 'fixtures/nest-chain');

function project(t, source = fixture) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-nest-fixture-'));
  const cwd = path.join(root, 'app');
  fs.cpSync(source, cwd, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });
  const edit = (file, transform) => {
    const absolute = path.join(cwd, file);
    fs.writeFileSync(absolute, transform(fs.readFileSync(absolute, 'utf8')));
  };
  const query = target => run('query', 'wrappers', target)
    .replace(/^Project: .*\n/m, '').replace(/\(index \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z, /, '(index <timestamp>, ');
  return { cwd, run, edit, query };
}

// @IdParam and @CurrentUser on GET /items/:id keep only the parameter pipe order unverified.
function onlyPipeOrderPartial(output) {
  assert.deepEqual(output.match(/^# (?:partial|complete).*$/gm),
    [output.match(/^# partial: pipe order across parameter decorators not verified \(main.ts:\d+\)$/m)?.[0]]);
}

function golden(name, output) {
  assert.equal(output, fs.readFileSync(path.join(__dirname, 'goldens', `backend-${name}.txt`), 'utf8'));
}

test('Nest chains preserve route, middleware, decorator and enhancer order', t => {
  const { run, query } = project(t);
  assert.match(run('graph'), /nestjs router/);
  const read = query('GET /api/records/member/read');
  golden('nest-read', read);
  assert.doesNotMatch(read, /NeverMiddleware|WildcardMiddleware/);
  const write = query('POST /api/records/member/read');
  golden('nest-write', write);
  assert.doesNotMatch(write, /MemberMiddleware|SecondMiddleware|LastGuard|MethodPipe|InputPipe|ProviderPipe|StartupPipe|ClassPipe/);
  const exempt = query('GET /api/records/member/exempt');
  assert.doesNotMatch(exempt, /MemberMiddleware|SecondMiddleware/);
  const open = query('GET /api/records/open');
  assert.doesNotMatch(open, /ControllerMiddleware|mounted/);
  assert.match(open, /^# partial: custom decorator opaque not resolved \(main.ts:\d+\)$/m);
  assert.match(query('GET /api/records/wild/example'), /middleware WildcardMiddleware /);
  assert.match(query('/api/records/member/read'), /^# ambiguous wrappers /m);
  assert.doesNotMatch(query('GET /api/detached'), /Detached.hidden|NeverMiddleware/);
  assert.match(run('query', 'search', 'records/member', '--kind', 'route'), /GET \/api\/records\/member\/read/);
  assert.match(run('query', 'impact', 'MemberMiddleware'), /GET \/api\/records\/member\/read wrapper 5\//);
});

test('Nest pipes run only for eligible handler arguments', t => {
  const { query } = project(t);
  for (const route of ['request', 'headers']) {
    const output = query(`GET /api/records/${route}`);
    assert.match(output, /# complete:/);
    assert.doesNotMatch(output, /^\d+ .* pipe /m);
  }
  golden('nest-body', query('POST /api/records/body'));
  const custom = query('GET /api/records/custom');
  assert.match(custom, /pipe ClassPipe .*\n\d+ .* pipe InputPipe \[param; @Custom value/);
  assert.match(custom, /# complete:/);
  golden('nest-mixed', query('POST /api/records/mixed'));
  const unknown = query('GET /api/records/unknown-parameter');
  assert.doesNotMatch(unknown, /^\d+ .* pipe |^# complete:/m);
  assert.match(unknown, /# partial: parameter decorator unresolved \(main.ts:\d+\)/);
});

test('Nest version, prefix and unsafe bootstrap inputs refresh and report partial answers', t => {
  const { query, edit } = project(t);
  assert.match(query('GET /api/records/wild/example'), /middleware WildcardMiddleware /);
  edit('package-lock.json', content => content.replace('7.6.18', '11.1.18'));
  const wildcard = query('GET /api/records/wild/example');
  assert.equal(wildcard.match(/# partial: semantics not verified for @nestjs\/core 11/g)?.length, 1);
  assert.match(wildcard, /# partial: path match uncertain in middleware forRoutes/);
  assert.doesNotMatch(wildcard, /^\d+ .* WildcardMiddleware |^# complete:/m);
  edit('main.ts', content => content
    .replace("app.setGlobalPrefix('api');", "app.setGlobalPrefix(process.env.PREFIX);")
    .replace('await app.listen(3000);', 'await app.listen(3000);\n  app.use(startup);'));
  const dynamic = query('POST /prefix/records/member/any');
  golden('nest-dynamic', dynamic);
  assert.doesNotMatch(dynamic, /MemberMiddleware|SecondMiddleware|# complete/);
});

test('Nest static URI versions and prefix exclusions retain source evidence', t => {
  const { query, edit } = project(t);
  edit('package-lock.json', content => content.replace('7.6.18', '11.1.18'));
  edit('main.ts', content => content
    .replace('UseGuards, UseInterceptors, UsePipes', 'UseGuards, UseInterceptors, UsePipes, VersioningType, Version')
    .replace("@Get('open')", "@Get('open')\n  @Version('2')")
    .replace("app.setGlobalPrefix('api');", "app.setGlobalPrefix('api', {exclude: ['records/open']});\n  app.enableVersioning({type: VersioningType.URI});"));
  assert.match(query('GET /v2/records/open'), /handler main.ts:\d+ Records.open/);
  assert.doesNotMatch(query('GET /api/v2/records/open'), /handler main.ts:/);
});

test('Nest preserves plain fluent registrations and applies object CORS options at init', t => {
  const { edit, query } = project(t);
  edit('main.ts', content => content
    .replace(".exclude('/api/records/member/exempt')", '')
    .replace(".exclude('/api/records/open')", '')
    .replace('cors: true', "cors: { origin: 'https://example.com' }")
    .replace('await app.listen(3000);', 'await app.init();'));
  golden('nest-fluent', query('GET /api/records/member/read'));
});

test('Nest reports middleware on a supplied HTTP instance as unresolved', t => {
  const { edit, query } = project(t);
  edit('main.ts', content => content
    .replace('import {', "import express from 'express';\nimport { ExpressAdapter } from '@nestjs/platform-express';\nimport {")
    .replace('const app = await NestFactory.create(Root, appOptions);',
      'const server = express();\n  server.use(startup);\n  const app = await NestFactory.create(Root, new ExpressAdapter(server), appOptions);'));
  const target = 'GET /api/records/member/read';
  golden('nest-external-server', query(target));
  edit('main.ts', content => content.replace('new ExpressAdapter(server)', 'new ExpressAdapter()'));
  assert.match(query(target), /# complete:/);
  edit('main.ts', content => content.replace('const server = express();', 'const server = new ExpressAdapter();')
    .replace('new ExpressAdapter(), appOptions', 'server, appOptions'));
  assert.match(query(target), /# partial: pre-configured HTTP server unresolved/);
});

test('Nest reports unresolved fluent consumer calls and configure properties', t => {
  const { edit, query } = project(t);
  edit('main.ts', content => content.replace(".forRoutes('records/wild/*');",
    ".forRoutes('records/wild/*').unknown().apply(NeverMiddleware).forRoutes('records/member');"));
  const unresolved = query('GET /api/records/member/read');
  assert.match(unresolved, /middleware consumer call unresolved \(main.ts:\d+\)/);
  assert.doesNotMatch(unresolved, /NeverMiddleware|# complete:/);
  edit('main.ts', content => content.replace('class Feature {\n  configure(consumer) {',
    'class Feature {\n  configure = (consumer) => {'));
  const property = query('GET /api/records/member/read');
  assert.match(property, /middleware configure property unresolved \(main.ts:\d+\)/);
  assert.doesNotMatch(property, /# complete:/);
});

test('Nest prefers the application selected by startup metadata', t => {
  const { cwd, edit, query } = project(t);
  fs.writeFileSync(path.join(cwd, 'admin.ts'), `
    import { Module } from '@nestjs/common';
    import { NestFactory } from '@nestjs/core';
    @Module({}) class Admin {}
    const app = NestFactory.create(Admin);
  `);
  const target = 'GET /api/records/member/read';
  assert.match(query(target), /multiple Nest applications/);
  fs.writeFileSync(path.join(cwd, 'nest-cli.json'), '{"sourceRoot":".","entryFile":"main"}');
  assert.match(query(target), /# complete:/);
  edit('nest-cli.json', () => '{}');
  edit('package.json', content => JSON.stringify({ ...JSON.parse(content), main: 'dist/main.js' }));
  assert.match(query(target), /# complete:/);
  edit('package.json', content => JSON.stringify({ ...JSON.parse(content), main: 'dist/admin.js', scripts: { start: 'node main.js' } }));
  assert.match(query(target), /# complete:/);
});

test('Nest dependency at a workspace root without a bootstrap yields partial coverage', t => {
  const { cwd, run, query } = project(t);
  fs.unlinkSync(path.join(cwd, 'main.ts'));
  fs.mkdirSync(path.join(cwd, 'apps/web/src'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'apps/web/package.json'), '{"name":"web","dependencies":{"vite":"^5"}}');
  fs.writeFileSync(path.join(cwd, 'apps/web/src/main.tsx'), 'export const Web = () => <main />;');
  fs.writeFileSync(path.join(cwd, 'package.json'),
    '{"name":"workspace","workspaces":["apps/*"],"dependencies":{"@nestjs/core":"^7.6.18"}}');
  assert.match(run('graph'), /nestjs router/);
  const result = query('GET /');
  assert.match(result, /NestFactory.create unresolved \(package.json:1\)/);
  assert.doesNotMatch(result, /# complete:/);
});

const unseen = path.join(__dirname, 'fixtures/nest-unseen');

test('Nest expands composite decorators, factory parameter decorators, provider factories and setup helpers', t => {
  const { query } = project(t, unseen);
  const show = query('GET /items/:id');
  golden('nest-unseen', show);
  // applyDecorators applies its arguments in order after the decorators below it.
  assert.match(show, /guard LastGuard .*\n.* guard SessionGuard \[method; @UseGuards; via @Auth;.*\n.* guard RoleGuard /);
  const uuid = query('GET /items/uuid/:uuid');
  assert.match(uuid, /pipe ParseUUIDPipe\(new\) \[param; @UUIDParam uuid; via @Param; library @nestjs\/common\]/);
  assert.match(uuid, /# complete:/);
  assert.match(query('GET /dev/ping'), /# complete:/);
  assert.match(query('GET /prod/ping'), /0 results/);
});

test('Nest keeps pipe order partial when a wrapped parameter decorator shares a handler with another pipeable argument', t => {
  const { edit, query } = project(t, unseen);
  edit('main.ts', content => content
    .replace("import { Controller, Get, Module, UseGuards } from '@nestjs/common';",
      "import { Controller, Get, Module, Param, ParseIntPipe, Query, UseGuards } from '@nestjs/common';")
    .replace('@Controller(\'items\')', `class IdPipe extends ParseIntPipe {}
class LimitPipe extends ParseIntPipe {}
const IntParam = (name: string) => Param(name, IdPipe);

@Controller('paged')
export class Paged {
  @Get(':id')
  list(@IntParam('id') id: number, @Query('limit', LimitPipe) limit: number) {}
}

@Controller('items')`)
    .replace('controllers: [Items],', 'controllers: [Items, Paged],'));
  // Nest 7.6.18 started LimitPipe before IdPipe for GET /paged/7?limit=5; the listed declaration order is not verified.
  const paged = query('GET /paged/:id');
  assert.match(paged, /pipe IdPipe \[param; @IntParam id; via @Param;.*\n.* pipe LimitPipe \[param; @Query limit;/);
  assert.match(paged, /# partial: pipe order across parameter decorators not verified \(main.ts:\d+\)/);
  assert.doesNotMatch(paged, /# complete:/);
});

test('Nest setup helpers apply once per call, and an escaped application reference is partial', t => {
  const { edit, query } = project(t, unseen);
  edit('main.ts', content => content.replace('await setupApp(app);', 'await setupApp(app);\n  await setupApp(app);'));
  const twice = query('GET /items/:id');
  assert.match(twice, /^1 setup.ts:9 middleware helmet\(\) .*\n2 setup.ts:9 middleware helmet\(\) .*\n3 setup.ts:10 guard StartupGuard\(new\) .*\n4 setup.ts:10 guard StartupGuard\(new\) /m);
  onlyPipeOrderPartial(twice);
  edit('setup.ts', content => content.replace('app.use(helmet());', 'app.use(helmet());\n  const box = { app };\n  box.app.useGlobalGuards(new StartupGuard());'));
  const escaped = query('GET /items/:id');
  assert.match(escaped, /# partial: application reference unresolved \(setup.ts:10\)/);
  assert.doesNotMatch(escaped, /# complete:/);
  edit('setup.ts', content => content.replace('const box = { app };\n  box.app.useGlobalGuards(new StartupGuard());', ''));
  edit('main.ts', content => content.replace('await setupApp(app);\n  await setupApp(app);', 'const holder = [app];\n  await setupApp(holder[0]);'));
  const listed = query('GET /items/:id');
  assert.match(listed, /# partial: application reference unresolved \(main.ts:\d+\)/);
  assert.doesNotMatch(listed, /# complete:/);
  // A registration in a helper's default parameter value runs at the call and is not walked.
  edit('main.ts', content => content.replace('const holder = [app];\n  await setupApp(holder[0]);', 'await setupApp(app);'));
  edit('setup.ts', content => content.replace('setupApp(app: INestApplication)',
    'setupApp(app: INestApplication, _registration = app.useGlobalGuards(new StartupGuard()))'));
  const defaulted = query('GET /items/:id');
  assert.match(defaulted, /# partial: setup helper parameter default unresolved \(setup.ts:\d+\)/);
  assert.doesNotMatch(defaulted, /# complete:/);
});

test('Nest computed imports stay partial for environment defaults and unrecognized statements', t => {
  const { cwd, edit, query } = project(t, unseen);
  // Deploy-time environments are never visible, so an env default is never a complete answer.
  edit('modules.ts', content => content.replace('switch (MODE)', "switch (process.env.APP_MODE || 'development')"));
  const dev = query('GET /dev/ping');
  assert.match(dev, /handler modules.ts:\d+ DevTools.ping/);
  assert.match(dev, /# partial: module imports assume process.env.APP_MODE unset \(default "development"\) \(modules.ts:\d+\)/);
  assert.doesNotMatch(dev, /^# assumed:|# complete:/m);
  assert.match(query('GET /shared/ping'), /# partial: module imports assume process.env.APP_MODE unset/);
  fs.writeFileSync(path.join(cwd, '.env'), 'OTHER=1\n');
  assert.doesNotMatch(query('GET /dev/ping'), /# complete:/);
  // A switch subject held in a const is followed the same way.
  edit('modules.ts', content => content
    .replace("switch (process.env.APP_MODE || 'development')", 'switch (mode)')
    .replace('const modules = [...common];', "const modules = [...common];\n  const mode = process.env.APP_MODE ?? 'development';"));
  assert.match(query('GET /dev/ping'), /# partial: module imports assume process.env.APP_MODE unset/);
  // An env-dependent case label is not evaluated.
  edit('modules.ts', content => content
    .replace("const mode = process.env.APP_MODE ?? 'development';", "const mode = 'development';")
    .replace("case 'production':", "case process.env.PROD_MODE || 'development':"));
  const label = query('GET /shared/ping');
  assert.match(label, /# partial: module imports unresolved \(main.ts:\d+\)/);
  assert.doesNotMatch(label, /# complete:/);
  // A statement that may change the list (here removing DevModule) is not evaluated.
  edit('modules.ts', content => content
    .replace("case process.env.PROD_MODE || 'development':", "case 'production':")
    .replace('  return modules;', '  const ignored = modules.pop();\n  return modules;'));
  const popped = query('GET /shared/ping');
  assert.match(popped, /# partial: module imports unresolved \(main.ts:\d+\)/);
  assert.doesNotMatch(popped, /# complete:/);
  edit('modules.ts', content => content.replace('const ignored = modules.pop();', 'modules.splice(0, 1);'));
  assert.match(query('GET /shared/ping'), /# partial: module imports unresolved/);
});

test('Nest computed imports stay partial when a list they read is changed or aliased anywhere', t => {
  const { edit, query } = project(t, unseen);
  // A conditional push to a module-level list the helper spreads.
  edit('modules.ts', content => content.replace('const common = [SharedModule];',
    "const common = [SharedModule];\nif (process.env.NODE_ENV === 'production') common.push(ProdModule);"));
  const shared = query('GET /shared/ping');
  assert.match(shared, /# partial: module imports unresolved \(main.ts:\d+\)/);
  assert.doesNotMatch(shared, /# complete:/);
  // A push through an alias of the evaluated list.
  edit('modules.ts', content => content
    .replace("\nif (process.env.NODE_ENV === 'production') common.push(ProdModule);", '')
    .replace('  return modules;', '  const extra = modules;\n  extra.push(ProdModule);\n  return modules;'));
  const aliased = query('GET /shared/ping');
  assert.match(aliased, /# partial: module imports unresolved \(main.ts:\d+\)/);
  assert.doesNotMatch(aliased, /# complete:/);
  // A named list used directly as `imports:` is checked the same way.
  edit('modules.ts', content => content.replace('  const extra = modules;\n  extra.push(ProdModule);\n', '')
    .replace('const common = [SharedModule];', 'export const common = [SharedModule];\ncommon.push(ProdModule);'));
  edit('main.ts', content => content.replace("import { featureModules } from './modules';", "import { common } from './modules';")
    .replace('imports: [...featureModules()],', 'imports: common,'));
  const direct = query('GET /shared/ping');
  assert.match(direct, /# partial: module imports unresolved \(main.ts:\d+\)/);
  assert.doesNotMatch(direct, /# complete:/);
  edit('modules.ts', content => content.replace('\ncommon.push(ProdModule);', ''));
  assert.match(query('GET /shared/ping'), /# complete:/);
});

test('Nest keeps nested setup calls and registrations after an early exit partial', t => {
  const { edit, query } = project(t, unseen);
  // JavaScript evaluates register(app) before setupApp runs.
  edit('setup.ts', content => content + `
export class RegisterGuard {}
export function register(app: INestApplication) {
  app.useGlobalGuards(new RegisterGuard());
  return 1;
}
`);
  edit('main.ts', content => content.replace("import { setupApp } from './setup';", "import { setupApp, register } from './setup';")
    .replace('await setupApp(app);', 'await setupApp(app, register(app));'));
  const nested = query('GET /items/:id');
  assert.match(nested, /# partial: application call order unresolved \(main.ts:\d+\)/);
  assert.doesNotMatch(nested, /# complete:/);
  // A registration after a throw in the bootstrap body runs only when the throw does not.
  edit('main.ts', content => content.replace('await setupApp(app, register(app));',
    "if (!process.env.PORT) throw new Error('PORT');\n  await setupApp(app);"));
  const thrown = query('GET /items/:id');
  assert.match(thrown, /guard StartupGuard\(new\) .*\[cond\]/);
  assert.doesNotMatch(thrown, /# complete:/);
  // The same inside a helper.
  edit('main.ts', content => content.replace("if (!process.env.PORT) throw new Error('PORT');\n  ", ''));
  edit('setup.ts', content => content.replace('  app.useGlobalGuards(new StartupGuard());',
    "  if (!process.env.PORT) throw new Error('PORT');\n  app.useGlobalGuards(new StartupGuard());"));
  const helper = query('GET /items/:id');
  assert.match(helper, /guard StartupGuard\(new\) .*\[cond\]/);
  assert.doesNotMatch(helper, /# complete:/);
});

test('Nest follows fluent application calls in setup helpers and the bootstrap body', t => {
  const { edit, query } = project(t, unseen);
  // INestApplication.use returns the application, so both middleware run.
  edit('setup.ts', content => content.replace('app.use(helmet());',
    'app.use(helmet()).use(requestLog);')
    .replace('export class StartupGuard {}', 'export class StartupGuard {}\nfunction requestLog(req, res, next) { next(); }'));
  const helper = query('GET /items/:id');
  assert.match(helper, /^1 setup.ts:\d+ middleware helmet\(\) .*\n2 setup.ts:\d+ middleware requestLog \[app; app.use; def setup.ts:\d+\]/m);
  onlyPipeOrderPartial(helper);
  edit('setup.ts', content => content.replace('app.use(helmet()).use(requestLog);', ''));
  edit('main.ts', content => content.replace('await setupApp(app);', 'app.use(helmet()).useGlobalGuards(new StartupGuard());\n  await setupApp(app);')
    .replace("import { setupApp } from './setup';", "import helmet from 'helmet';\nimport { setupApp, StartupGuard } from './setup';"));
  const inline = query('GET /items/:id');
  assert.match(inline, /^1 main.ts:\d+ middleware helmet\(\) .*\n2 main.ts:\d+ guard StartupGuard\(new\) .*\n3 setup.ts:\d+ guard StartupGuard\(new\) /m);
  onlyPipeOrderPartial(inline);
  // A link whose result is not known to be the application hides the rest of the chain.
  edit('main.ts', content => content.replace('app.use(helmet()).useGlobalGuards', 'app.use(helmet()).getHttpAdapter().useGlobalGuards'));
  const opaque = query('GET /items/:id');
  assert.match(opaque, /# partial: application call chain unresolved \(main.ts:\d+\)/);
  assert.doesNotMatch(opaque, /# complete:/);
});

test('Nest computed imports from a generator function stay partial', t => {
  const { edit, query } = project(t, unseen);
  // Spreading a generator yields its yielded values, not the array it returns.
  edit('modules.ts', content => content.replace('export function featureModules()', 'export function* featureModules()'));
  const generated = query('GET /shared/ping');
  assert.match(generated, /# partial: module imports unresolved \(main.ts:\d+\)/);
  assert.doesNotMatch(generated, /# complete:/);
});

test('Nest keeps unresolvable composite, factory and helper sites partial', t => {
  const { edit, query } = project(t, unseen);
  edit('decorators.ts', content => content
    .replace("const key = 'auth';", "const key = 'auth';\n  if (roles.length > 1) return UseGuards(RoleGuard);")
    .replace("return Param('id', new ParseIntPipe());", "return process.env.LOOSE ? Param('id') : Param('id', new ParseIntPipe());"));
  edit('main.ts', content => content
    .replace('useFactory: () => new TimeoutInterceptor(5000)', 'useFactory: async () => new TimeoutInterceptor(5000)')
    .replace('await setupApp(app);', 'if (process.env.SETUP) await setupApp(app);'));
  const show = query('GET /items/:id');
  assert.match(show, /# partial: custom decorator Auth not resolved \(main.ts:\d+\)/);
  assert.match(show, /# partial: parameter decorator unresolved \(main.ts:\d+\)/);
  assert.match(show, /# partial: APP_INTERCEPTOR implementation unresolved \(main.ts:\d+\)/);
  assert.match(show, /# partial: conditional registration \(setup.ts:9\)/);
  assert.match(show, /middleware helmet\(\) .*\[cond\]/);
  assert.doesNotMatch(show, /# complete:|TimeoutInterceptor|SessionGuard/);
  edit('main.ts', content => content.replace('if (process.env.SETUP) await setupApp(app);', 'setupApp(app);'));
  assert.match(query('GET /items/uuid/:uuid'), /# partial: application passed to unresolved call \(main.ts:\d+\)/);
  edit('modules.ts', content => content.replace('switch (MODE)', 'switch (process.env.APP_MODE)'));
  const dynamic = query('GET /shared/ping');
  assert.match(dynamic, /# partial: module imports unresolved \(main.ts:\d+\)/);
  assert.doesNotMatch(dynamic, /^# assumed:|# complete:/m);
});

test('Nest URI versioning defaults, prefixes, neutral versions and RouterModule class children', t => {
  const { edit, query } = project(t, unseen);
  edit('package-lock.json', content => content.replace('7.6.18', '11.1.18'));
  edit('main.ts', content => content
    .replace("import { Controller, Get, Module, UseGuards } from '@nestjs/common';",
      "import { Controller, Get, Module, UseGuards, Version, VERSION_NEUTRAL, VersioningType } from '@nestjs/common';")
    .replace("@Get(':id')", "@Get(':id')\n  @Version('1')")
    .replace("@Get('uuid/:uuid')", "@Get('uuid/:uuid')\n  @Version(['2', VERSION_NEUTRAL, '2'])")
    .replace('await app.listen(3000);', 'app.enableVersioning();\n  await app.listen(3000);'));
  assert.match(query('GET /v1/items/:id'), /handler main.ts:\d+ Items.show/);
  assert.match(query('GET /items/:id'), /0 results/);
  assert.match(query('GET /v2/items/uuid/:uuid'), /handler main.ts:\d+ Items.byUuid/);
  assert.match(query('GET /items/uuid/:uuid'), /handler main.ts:\d+ Items.byUuid/);
  assert.match(query('GET /shared/ping'), /handler modules.ts:\d+ SharedTools.ping/);
  assert.doesNotMatch(query('GET /shared/ping'), /URI versioning configuration unresolved/);
  edit('main.ts', content => content.replace('app.enableVersioning();',
    "app.enableVersioning({ type: VersioningType.URI, defaultVersion: '3', prefix: 'ver' });"));
  assert.match(query('GET /ver1/items/:id'), /handler main.ts:\d+ Items.show/);
  assert.match(query('GET /ver3/shared/ping'), /handler modules.ts:\d+ SharedTools.ping/);
  assert.match(query('GET /shared/ping'), /0 results/);
  edit('modules.ts', content => content
    .replace("import { Controller, Get, Module } from '@nestjs/common';",
      "import { Controller, Get, Module } from '@nestjs/common';\nimport { RouterModule } from '@nestjs/core';")
    .replace('const common = [SharedModule];', `const TOOLS = [SharedModule];
@Module({ imports: [...TOOLS, RouterModule.register([{ path: 'tools', module: ToolsModule, children: [...TOOLS] }])] })
export class ToolsModule {}
const common = [ToolsModule];`));
  const tools = query('GET /ver3/tools/shared/ping');
  assert.match(tools, /handler modules.ts:\d+ SharedTools.ping/);
  assert.doesNotMatch(tools, /RouterModule path unresolved/);
  // A scalar '' is falsy, so Nest uses the controller or default version instead
  // (core router/route-path-factory.js getVersion: methodVersion || controllerVersion).
  edit('main.ts', content => content.replace("@Version('1')", "@Version('')"));
  assert.match(query('GET /ver3/items/:id'), /handler main.ts:\d+ Items.show/);
  assert.match(query('GET /items/:id'), /0 results/);
  assert.match(query('GET /ver/items/:id'), /0 results/);
  // A version applied through a composite decorator is reported at the route.
  edit('decorators.ts', content => content
    .replace('applyDecorators, createParamDecorator,', 'applyDecorators, createParamDecorator, Version,')
    .replace('export const Cached =', "export const V2 = () => applyDecorators(Version('2'), UseGuards(RoleGuard));\nexport const Cached ="));
  edit('main.ts', content => content
    .replace("import { Auth, Cached,", "import { V2, Auth, Cached,")
    .replace("@Version('')", '@V2()'));
  const composite = query('GET /ver3/items/:id');
  assert.match(composite, /# partial: route version set through a composite decorator unresolved \(main.ts:\d+\)/);
  assert.match(composite, /guard RoleGuard \[method; @UseGuards; via @V2;/);
  edit('main.ts', content => content.replace('@V2()', "@applyDecorators(Version('2'))")
    .replace("import { V2, Auth, Cached,", "import { applyDecorators } from '@nestjs/common';\nimport { V2, Auth, Cached,"));
  assert.match(query('GET /ver3/items/:id'), /# partial: route version set through a composite decorator unresolved \(main.ts:\d+\)/);
});

test('Nest shows Fastify hooks added on a pre-built adapter and keeps plugins partial', t => {
  const { cwd, edit, query } = project(t, unseen);
  fs.writeFileSync(path.join(cwd, 'adapter.ts'), `import { FastifyAdapter } from '@nestjs/platform-fastify';
export function stamp(request: unknown, reply: unknown, done: () => void) { done(); }
const adapter = new FastifyAdapter({ trustProxy: true });
adapter.getInstance().addHook('onRequest', stamp);
adapter.getInstance().addHook('preHandler', (request, reply, done) => done());
adapter.getInstance().addHook('onRequest', (request, reply, done) => done());
adapter.getInstance().addHook('onSend', (request, reply, payload, done) => done(null, payload));
export { adapter as httpAdapter };
`);
  edit('main.ts', content => content
    .replace("import { setupApp } from './setup';", "import { setupApp } from './setup';\nimport { httpAdapter } from './adapter';")
    .replace('NestFactory.create(Root)', 'NestFactory.create(Root, httpAdapter)'));
  const hooked = query('GET /items/uuid/:uuid');
  assert.match(hooked, /^1 adapter.ts:4 middleware stamp \[app; fastify addHook "onRequest"; def adapter.ts:2\]\n2 adapter.ts:6 middleware onRequest hook .*\n3 setup.ts:9 middleware helmet\(\) .*\n4 adapter.ts:5 middleware preHandler hook .*\n5 setup.ts:10 guard StartupGuard/m);
  assert.match(hooked, /^# not shown: Fastify onSend hooks \(response path\)$/m);
  assert.match(hooked, /# partial: custom or Fastify HTTP adapter \(main.ts:\d+\)/);
  assert.doesNotMatch(hooked, /pre-configured HTTP server unresolved|# complete:/);
  edit('adapter.ts', content => content.replace("export { adapter", "adapter.register(() => undefined);\nexport { adapter"));
  assert.match(query('GET /items/uuid/:uuid'), /# partial: Fastify plugin registration unresolved \(adapter.ts:8\)/);
  fs.writeFileSync(path.join(cwd, 'adapter.ts'), `import { FastifyAdapter } from '@nestjs/platform-fastify';
export function stamp(request: unknown, reply: unknown, done: () => void) { done(); }
export class HookedAdapter extends FastifyAdapter {
  constructor() {
    super({ logger: false });
    this.getInstance().addHook('onRequest', stamp);
  }
}
export const httpAdapter = new HookedAdapter();
`);
  const subclass = query('GET /items/uuid/:uuid');
  assert.match(subclass, /^1 adapter.ts:6 middleware stamp \[app; fastify addHook "onRequest"; def adapter.ts:2\]$/m);
  assert.doesNotMatch(subclass, /pre-configured HTTP server unresolved|custom HTTP adapter/);
  edit('adapter.ts', content => content.replace("super({ logger: false });", "super({ logger: false, skipMiddie: true });"));
  assert.match(query('GET /items/uuid/:uuid'), /# partial: Fastify adapter options unresolved \(adapter.ts:5\)/);
  edit('main.ts', content => content
    .replace("import { httpAdapter } from './adapter';", "import { stamp } from './adapter';\nimport { FastifyAdapter } from '@nestjs/platform-fastify';")
    .replace('const app = await NestFactory.create(Root, httpAdapter);', `const adapter = new FastifyAdapter();
  adapter.getInstance().addHook('onRequest', stamp);
  const app = await NestFactory.create(Root, adapter);
  adapter.getInstance().addHook('preHandler', stamp);`));
  const local = query('GET /items/uuid/:uuid');
  assert.match(local, /^1 main.ts:\d+ middleware stamp \[app; fastify addHook "onRequest"; def adapter.ts:2\]$/m);
  assert.match(local, /middleware stamp \[app; fastify addHook "preHandler"; def adapter.ts:2\] \[cond\]/);
  assert.match(local, /# partial: conditional Fastify hook \(main.ts:\d+\)/);
  // Nest registers middie during NestFactory.create, so onRequest hooks added afterwards and the
  // @fastify/cors hook run after app.use and module middleware.
  edit('main.ts', content => content
    .replace('NestFactory.create(Root, adapter);', `NestFactory.create(Root, adapter, { cors: true });
  adapter.getInstance().addHook('onRequest', stamp);`)
    .replace('class Root {}', 'class Root {\n  configure(consumer: any) {\n    consumer.apply(stamp).forRoutes(Items);\n  }\n}'));
  const ordered = query('GET /items/uuid/:uuid');
  assert.match(ordered, /^1 main.ts:\d+ middleware stamp \[app; fastify addHook "onRequest"; def adapter.ts:2\]\n2 setup.ts:9 middleware helmet\(\) .*\n3 main.ts:\d+ middleware stamp \[module; .*\n4 main.ts:\d+ middleware stamp \[app; fastify addHook "onRequest"; def adapter.ts:2\] \[cond\]\n5 main.ts:\d+ middleware cors \[app; app option cors: true\]\n6 main.ts:\d+ middleware stamp \[app; fastify addHook "preHandler"; def adapter.ts:2\] \[cond\]\n7 setup.ts:10 guard StartupGuard/m);
  edit('main.ts', content => content.replace('{ cors: true }', '{}')
    .replace('await setupApp(app);', 'app.enableCors();\n  await setupApp(app);'));
  // enableCors and post-create hooks in the bootstrap body run in source order.
  const after = query('GET /items/uuid/:uuid');
  assert.match(after, /^4 main.ts:\d+ middleware stamp \[app; fastify addHook "onRequest"; def adapter.ts:2\] \[cond\]\n5 main.ts:\d+ middleware cors \[app; enableCors\]\n/m);
  assert.doesNotMatch(after, /Fastify CORS order/);
  edit('main.ts', content => content.replace('app.enableCors();\n', '')
    .replace("  adapter.getInstance().addHook('onRequest', stamp);\n  adapter.getInstance().addHook('preHandler'",
      "  app.enableCors();\n  adapter.getInstance().addHook('onRequest', stamp);\n  adapter.getInstance().addHook('preHandler'"));
  const before = query('GET /items/uuid/:uuid');
  assert.match(before, /^4 main.ts:\d+ middleware cors \[app; enableCors\]\n5 main.ts:\d+ middleware stamp \[app; fastify addHook "onRequest"; def adapter.ts:2\] \[cond\]\n/m);
  // enableCors inside a setup helper: call order across frames is not modelled.
  edit('main.ts', content => content.replace('  app.enableCors();\n', ''));
  edit('setup.ts', content => content.replace('app.use(helmet());', 'app.use(helmet());\n  app.enableCors();'));
  assert.match(query('GET /items/uuid/:uuid'), /# partial: Fastify CORS order relative to hooks unresolved \(main.ts:\d+\)/);
  edit('setup.ts', content => content.replace('\n  app.enableCors();', ''));
  // @fastify/cors with hook: 'preHandler' runs after preValidation hooks, not with onRequest.
  edit('main.ts', content => content.replace("  adapter.getInstance().addHook('preHandler', stamp);",
    "  app.enableCors({ hook: 'preHandler' });\n  adapter.getInstance().addHook('preValidation', stamp);"));
  const handler = query('GET /items/uuid/:uuid');
  assert.match(handler, /^\d+ main.ts:\d+ middleware stamp \[app; fastify addHook "preValidation"; def adapter.ts:2\] \[cond\]\n\d+ main.ts:\d+ middleware cors\(\{ hook: 'preHandler' \}\) \[app; enableCors\]\n/m);
  assert.match(handler, /# partial: Fastify CORS hook option \(main.ts:\d+\)/);
  edit('main.ts', content => content.replace("app.enableCors({ hook: 'preHandler' });", 'app.enableCors({ hook: process.env.HOOK });'));
  assert.match(query('GET /items/uuid/:uuid'), /# partial: Fastify CORS hook unresolved \(main.ts:\d+\)/);
  edit('main.ts', content => content.replace("  app.enableCors({ hook: process.env.HOOK });\n", ''));
  // A subclass without a constructor passes its arguments to FastifyAdapter unchanged.
  fs.writeFileSync(path.join(cwd, 'adapter.ts'), `import { FastifyAdapter } from '@nestjs/platform-fastify';
export function stamp(request: unknown, reply: unknown, done: () => void) { done(); }
export class PlainAdapter extends FastifyAdapter {}
`);
  edit('main.ts', content => content
    .replace("import { stamp } from './adapter';", "import { stamp, PlainAdapter } from './adapter';")
    .replace('new FastifyAdapter()', 'new PlainAdapter({ skipMiddie: true })'));
  assert.match(query('GET /items/uuid/:uuid'), /# partial: Fastify adapter options unresolved \(main.ts:\d+\)/);
});

function wasmProject(t, name = 'fastapi-chain') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-wasm-fixture-'));
  const cwd = path.join(root, 'app');
  fs.cpSync(path.join(__dirname, 'fixtures', name), cwd, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });
  return {
    run, cwd,
    query(target) {
      return run('query', 'wrappers', target).replace(/^Project: .*\n/m, '')
        .replace(/\(index \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z, /, '(index <timestamp>, ');
    },
    edit(file, change) {
      const target = path.join(cwd, file);
      fs.writeFileSync(target, change(fs.readFileSync(target, 'utf8')));
    }
  };
}

test('FastAPI orders middleware, nested includes, dependencies, scopes and cache reuse', t => {
  const { run, query } = wasmProject(t);
  assert.match(run('graph'), /fastapi router/);
  const read = query('GET /api/v1/inner/records/user');
  golden('fastapi-read', read);
  assert.equal(read.split('\n').filter(line => /^\d+ .* dependency leaf /.test(line)).length, 2);
  assert.equal(read.split('\n').filter(line => /^\d+ .* dependency scoped /.test(line)).length, 1);
  assert.match(read, /# complete: indexed backend chains/);
  assert.doesNotMatch(read, /handler .* create/);
  const create = query('POST /api/v1/inner/records/users');
  golden('fastapi-write', create);
  assert.doesNotMatch(create, /dependency (?:leaf|route_dep|choose)\b/);
  assert.doesNotMatch(query('GET /api/v1/inner/records/users'), /^handler /m);
  assert.doesNotMatch(query('HEAD /api/v1/inner/records/user'), /^handler /m);
  assert.match(query('PUT /api/v1/inner/records/explicit/123/'), /^handler .* create$/m);
  assert.doesNotMatch(query('PUT /api/v1/inner/records/explicit/text/'), /^handler /m);
  assert.match(run('query', 'search', 'records/user', '--kind', 'route'), /POST \/api\/v1\/inner\/records\/users/);
  assert.match(run('query', 'impact', 'route_dep'), /GET \/api\/v1\/inner\/records\/user wrapper 12\/18/);
  assert.match(run('query', 'facts', 'GET /api/v1/inner/records/user'), /# partial: facts is not indexed for fastapi projects/);
});

test('FastAPI reports unresolved expressions and refreshes Python sources and manifests', t => {
  const { query, edit } = wasmProject(t);
  const target = 'GET /api/v1/inner/records/dynamic';
  const dynamic = query(target);
  golden('fastapi-dynamic', dynamic);
  assert.doesNotMatch(dynamic, /-> optional|-> required|# complete/);
  const annotated = query('GET /api/v1/inner/records/annotated');
  assert.match(annotated, /dependency OAuth2PasswordBearer\(tokenUrl="\/token", auto_error=False\)/);
  assert.match(annotated, /Annotated dependency semantics not supported by FastAPI 0.79/);
  edit('pyproject.toml', content => content.replace('0.79.1', '0.141.1'));
  const unverified = query('GET /api/v1/inner/records/user');
  assert.match(unverified, /# partial: semantics not verified for fastapi 0\.141\.1/);
  assert.equal(unverified.split('\n').filter(line => /^\d+ .* dependency scoped /.test(line)).length, 2);
  assert.match(unverified, /dependency scoped .* scopes \["write"\]/);
  edit('service/main.py', content => content
    .replace('    app.include_router', '    app.mount("/static", assets)\n    app.foo()\n    if enabled:\n        app.include_router')
    .replace('prefix=settings.prefix', 'prefix=runtime_prefix()'));
  const conditional = query(target);
  assert.match(conditional, /# partial: mounted sub-application not indexed/);
  assert.match(conditional, /# partial: unrecognized app call app\.foo/);
  assert.match(conditional, /# partial: conditional registration/);
  assert.match(conditional, /# partial: prefix unresolved/);
  assert.match(conditional, /^handler .* dynamic \[cond\]$/m);
  assert.doesNotMatch(conditional, /# complete/);
});

test('Starlette constructor and added middleware wrap native routes without FastAPI injection', t => {
  const { query } = wasmProject(t, 'fastapi-starlette');
  const output = query('HEAD /health');
  assert.match(output, /1 .* middleware Last .*\n2 .* middleware Constructor .*\nhandler .* health/m);
  assert.doesNotMatch(output, /dependency ignored/);
  assert.match(output, /# complete: indexed backend chains/);
});

test('FastAPI loads dotted module imports before copying routers at include sites', t => {
  const { cwd, query } = wasmProject(t);
  fs.renameSync(path.join(cwd, 'service/main.py'), path.join(cwd, 'main.py'));
  const file = path.join(cwd, 'main.py');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8')
    .replace('from . import endpoints as handlers', 'import service.endpoints')
    .replace('handlers.router', 'service.endpoints.router'));
  assert.match(query('POST /api/v1/inner/records/users'), /^handler service\/endpoints.py:\d+ create$/m);
});

test('workspace discovery includes Python apps without a package.json', t => {
  const { cwd, run } = wasmProject(t);
  const apps = path.join(cwd, 'apps');
  const api = path.join(apps, 'api');
  fs.mkdirSync(api, { recursive: true });
  for (const file of ['service', 'pyproject.toml']) fs.renameSync(path.join(cwd, file), path.join(api, file));
  fs.cpSync(path.join(__dirname, 'fixtures/nest-chain'), path.join(apps, 'nest'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ private: true, workspaces: ['apps/*'] }));
  assert.match(run('graph'), /apps\/api/);
  assert.match(run('graph', '--app', 'apps/api'), /fastapi router/);
});

test('frontend and Nest graph bundles keep the backend parsers unloaded', t => {
  const manifest = ['bundle-meta.json', 'cli-bundle-meta.json'].map(file => path.join(__dirname, '../out', file)).find(file => fs.existsSync(file));
  const metadata = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  for (const entry of ['graph.cjs', 'neorion.cjs']) {
    assert.equal(Object.keys(metadata.outputs[`../neorion/dist/${entry}`].inputs)
      .some(file => file.includes('web-tree-sitter') || file.includes('/backend/fastapi/') || file.includes('/backend/gin/')), false);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-wasm-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const probe = path.join(root, 'probe.cjs');
  fs.writeFileSync(probe, `process.on('exit', () => {
    if (Object.keys(require.cache).some(file => file.endsWith('/backend.cjs'))) process.exitCode = 73;
  });`);
  for (const name of ['pages-router', 'nest-chain']) {
    execFileSync(process.execPath, [cli, 'graph', path.join(__dirname, 'fixtures', name)], {
      env: { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache'), NODE_OPTIONS: `--require=${probe}` },
      encoding: 'utf8'
    });
  }
});

test('Gin snapshots middleware at group creation and route registration', t => {
  const { run, query } = wasmProject(t, 'gin-chain');
  assert.match(run('graph'), /gin router/);
  const early = query('GET /engine-early');
  golden('gin-engine-early', early);
  assert.doesNotMatch(early, /Late|Wrap/);
  assert.match(query('GET /engine-late'), /engine-middleware Late/);
  assert.doesNotMatch(query('GET /api/early'), /Late|Wrap/);

  const nested = query('GET /api/v1/nested/42');
  golden('gin-nested', nested);
  assert.doesNotMatch(nested, /Late|Wrap\(true\)/);
  assert.match(query('GET /api/v1/mutated'), /group-middleware routepack.Local/);
  const flat = query('POST /flat');
  assert.doesNotMatch(flat, /group-middleware|Wrap/);
  assert.match(query('POST /v2/grouped'), /group-middleware Wrap\(true\)/);
  const spread = query('GET /v2/spread');
  assert.match(spread, /group-middleware Before .*\n\d+ .* group-middleware Wrap\(false\)/);
  assert.match(spread, /# complete: indexed backend chains/);
  const plain = query('GET /plain');
  assert.match(plain, /engine-middleware Audit/);
  assert.doesNotMatch(plain, /gin\.Logger|gin\.Recovery/);
  assert.match(run('query', 'impact', 'Wrap'), /route GET \/v2\/spread wrapper/);
  assert.match(run('query', 'facts', 'GET /plain'), /# partial: facts is not indexed for gin projects/);
});

test('Gin resolves concrete paths, methods and trailing slashes', t => {
  const { query } = wasmProject(t, 'gin-chain');
  for (const target of ['GET /v2', 'GET /v2/', 'GET /v2/fixed',
    'CONNECT /v2/proxy', 'TRACE /v2/all', 'PATCH /v2/match', 'GET /v2/files/a/b']) {
    assert.match(query(target), /# complete: indexed backend chains/, target);
  }
  assert.match(query('GET /v2'), /^# route: .* GET \/v2$/m);
  assert.match(query('GET /v2/'), /^# route: .* GET \/v2\/$/m);
  assert.match(query('GET /v2/fixed'), /^# route: .* GET \/v2\/fixed$/m);
  assert.match(query('GET /v2/something'), /^# route: .* GET \/v2\/:param$/m);
  assert.doesNotMatch(query('PUT /v2/match'), /^handler /m);
  assert.doesNotMatch(query('CUSTOM /v2/all'), /^handler /m);
});

test('Gin reports dynamic and conditional registrations and refreshes Go sources and versions', t => {
  const { query, edit } = wasmProject(t, 'gin-chain');
  golden('gin-dynamic', query('GET /v2/dynamic/opaque'));
  assert.match(query('GET /v2/debug'), /^handler .* \[cond\]$/m);
  assert.match(query('GET /v2/after-debug'), /group-middleware Audit .* \[cond\]/);
  assert.match(query('GET /v2/after-debug'), /# partial: conditional registration/);
  assert.match(query('GET /prefix/suffix'), /# partial: prefix unresolved/);
  assert.match(query('GET /branch/recursive'), /# partial: recursive Gin registration call/);
  edit('main.go', content => content.replace('plain.Use(Audit)', 'plain.Use(Before)'));
  assert.match(query('GET /plain'), /engine-middleware Before/);
  edit('go.mod', content => content.replace('v1.10.0', 'v1.4.0'));
  assert.match(query('GET /plain'), /# partial: semantics not verified for gin v1\.4\.0/);
});

test('Gin annotates conflicting catch-all registrations', t => {
  const { query, edit } = wasmProject(t, 'gin-chain');
  edit('main.go', source => source.replace('plain.GET("/plain", Endpoint)',
    'plain.GET("/plain", Endpoint)\n\tplain.GET("/files/*rest", Endpoint)\n\tplain.GET("/files/static", Endpoint)'));
  assert.match(query('GET /files/static'), /# partial: path match uncertain: overlapping Gin registrations/);
});

test('Gin follows an immediately invoked registration closure with a captured group', t => {
  const { query, edit } = wasmProject(t, 'gin-chain');
  edit('main.go', source => source.replace('plain.GET("/plain", Endpoint)',
    'func() { plain.Use(Before); plain.GET("/plain", Endpoint) }()'));
  const output = query('GET /plain');
  assert.match(output, /engine-middleware Audit .*\n\d+ .* engine-middleware Before/);
  assert.match(output, /# complete: indexed backend chains/);
});

test('Gin treats configuration values escaped through pointers as unresolved', t => {
  const { query, edit } = wasmProject(t, 'gin-chain');
  edit('main.go', source => source.replace('"net/http"', '"net/http"\n "encoding/json"\n "flag"')
    .replace('func main() {', `type Config struct { Prefix string }
var Global = &Config{Prefix: "/global-default"}
func main() {`)
    .replace('plain.GET("/plain", Endpoint)', `plain.GET("/plain", Endpoint)
      cfg := Config{Prefix: "/json-default"}
      json.Unmarshal(data(), &cfg)
      plain.Group(cfg.Prefix).GET("/json-case", Endpoint)
      prefix := "/flag-default"
      address := &prefix
      flag.StringVar(address, "prefix", prefix, "")
      flag.Parse()
      plain.Group(prefix).GET("/flag-case", Endpoint)
      json.Unmarshal(data(), Global)
      plain.Group(Global.Prefix).GET("/global-case", Endpoint)`)
    + '\nfunc data() []byte { return nil }\n');
  for (const path of ['/real/json-case', '/v9/flag-case', '/production/global-case']) {
    const output = query(`GET ${path}`);
    assert.match(output, /# partial: prefix unresolved/);
    assert.match(output, /^handler .* Endpoint$/m);
    assert.doesNotMatch(output, /# complete:|\/(?:json|flag|global)-default/);
  }
});

test('Gin isolates by-value copies of a RouterGroup', t => {
  const { query, edit } = wasmProject(t, 'gin-chain');
  edit('main.go', source => source.replace('plain.GET("/plain", Endpoint)', `
    base := plain.Group("/copy")
    copy := *base
    copy.Use(Late)
    copy.GET("/copy", Endpoint)
    byValue(*base)
    base.GET("/original", Endpoint)`) + `
    func byValue(router g.RouterGroup) {
      router.Use(Before)
      router.GET("/by-value", Endpoint)
    }
  `);
  const original = query('GET /copy/original');
  assert.doesNotMatch(original, /Late|Before/);
  assert.match(original, /# complete: indexed backend chains/);
  assert.match(query('GET /copy/copy'), /group-middleware Late/);
  assert.match(query('GET /copy/by-value'), /group-middleware Before/);
});

test('Gin keeps Go struct copies separate and treats opaque factory effects as unresolved', t => {
  const { query, edit } = wasmProject(t, 'gin-chain');
  edit('main.go', source => source.replace('"net/http"', '"net/http"\n "fmt"')
    .replace('func main() {', `type Settings struct { Prefix string }
type Holder struct { Group g.RouterGroup }
var Returned = Settings{Prefix: "/returned"}
func ReadSettings() Settings { return Returned }
func Factory(settings *Settings) g.HandlerFunc {
  settings.Prefix = "/applied"
  return Audit
}
func main() {`)
    .replace('plain.GET("/plain", Endpoint)', `
      cfg := Settings{Prefix: "/initial"}
      other := cfg
      other.Prefix = "/changed"
      fmt.Println(cfg)
      plain.Group(cfg.Prefix).GET("/copy", Endpoint)
      pointer := &Settings{Prefix: "/pointer"}
      dereferenced := *pointer
      dereferenced.Prefix = "/changed"
      plain.Group(pointer.Prefix).GET("/copy", Endpoint)
      fromReturn := ReadSettings()
      fromReturn.Prefix = "/changed"
      plain.Group(Returned.Prefix).GET("/copy", Endpoint)
      base := plain.Group("/holder")
      holder := Holder{Group: *base}
      holder.Group.Use(Late)
      base.GET("/base", Endpoint)
      dynamic := Settings{Prefix: "/default"}
      plain.Use(Factory(&dynamic))
      plain.Group(dynamic.Prefix).GET("/factory", Endpoint)
    `));
  for (const path of ['/initial/copy', '/pointer/copy', '/returned/copy']) {
    assert.match(query(`GET ${path}`), /# complete: indexed backend chains/);
  }
  const base = query('GET /holder/base');
  assert.match(base, /# complete: indexed backend chains/);
  assert.doesNotMatch(base, /group-middleware Late/);
  const dynamic = query('GET /applied/factory');
  assert.match(dynamic, /engine-middleware Factory\(&dynamic\)/);
  assert.match(dynamic, /# partial: prefix unresolved/);
});

test('FastAPI flags opaque endpoint decorators at their application sites', t => {
  const { query } = wasmProject(t, 'fastapi-review/decorators');
  for (const route of ['audited', 'plain', 'configured', 'above', 'explicit', 'registered']) {
    golden(`fastapi-review-${route}`, query(`GET /${route}`));
  }
});

test('FastAPI keeps the inner chain and reports outer ASGI wrapper assignments', t => {
  const wrapped = wasmProject(t, 'fastapi-review/wrapped');
  const rewrapped = wasmProject(t, 'fastapi-review/rewrapped');
  golden('fastapi-review-wrapped', wrapped.query('GET /w'));
  golden('fastapi-review-rewrapped', rewrapped.query('GET /w'));
  wrapped.edit('main.py', content => content.replace('main:app', 'main:unserved'));
  const other = wrapped.query('GET /w');
  assert.match(other, /^handler main.py:\d+ other$/m);
  assert.match(other, /^# complete:/m);
  wrapped.edit('main.py', content => content
    .replace('app = Outer(fastapi_app)', 'application = Outer(app=fastapi_app)\napp = Outer(application)')
    .replace('main:unserved', 'main:app'));
  const nested = wrapped.query('GET /w');
  assert.equal(nested.match(/^# partial: ASGI wrapper Outer not resolved/gm)?.length, 2);

  rewrapped.edit('main.py', content => content.replace(/app = FastAPI\(\)\n[\s\S]*?app = Outer\(app\)/, block =>
    'def create_app():\n' + block.replace(/^(.+)$/gm, '    $1') + '\n    return app\n\napp = create_app()'));
  const factory = rewrapped.query('GET /w');
  assert.match(factory, /^# partial: ASGI wrapper Outer not resolved/m);
  assert.match(factory, /^handler main.py:\d+ w$/m);
});

test('FastAPI keeps the inner chain for wrappers returned by app factories', async t => {
  for (const [form, result] of [
    ['positional', 'return Outer(fa)'],
    ['keyword', 'return Outer(app=fa)'],
    ['local', 'wrapped = Outer(fa)\n    return wrapped']
  ]) {
    await t.test(form, t => {
      const { edit, query } = wasmProject(t, 'fastapi-review/factory');
      edit('main.py', content => content.replace('return Outer(fa)', result));
      golden(`fastapi-review-factory-${form}`, query('GET /w'));
    });
  }
});

test('FastAPI reports opaque or conditional served app expressions', t => {
  const { edit, query } = wasmProject(t, 'fastapi-review/factory');
  edit('main.py', content => content.replace('return Outer(fa)', 'return Outer(\n        Outer(fa)\n    )'));
  assert.equal(query('GET /w').match(/^# partial: ASGI wrapper Outer not resolved/gm)?.length, 2);
  edit('main.py', content => content.replace('return Outer(\n        Outer(fa)\n    )', 'return Outer(fa)'));
  edit('main.py', content => content.replace('return Outer(fa)', 'return Outer(fa) if flag else fa'));
  assert.match(query('GET /w'), /^# partial: .*conditional app expression unresolved/m);
  edit('main.py', content => content.replace('return Outer(fa) if flag else fa', 'if flag:\n        return Outer(fa)\n    return fa'));
  assert.match(query('GET /w'), /^# partial: .*conditional factory return unresolved/m);
  edit('main.py', content => content
    .replace('    if flag:\n        return Outer(fa)\n    return fa', '    return fa')
    .replace('app = create_app()', 'serve = lambda: Outer(app=create_app())\napp = serve()'));
  assert.match(query('GET /w'), /^# partial: .*ASGI wrapper Outer not resolved/m);
});

test('FastAPI names dotenv files that can override a settings-derived prefix', t => {
  const { cwd, edit, query } = wasmProject(t, 'fastapi-review/settings');
  golden('fastapi-review-settings', query('GET /api/ping'));
  fs.renameSync(path.join(cwd, '.env'), path.join(cwd, 'prefix.env'));
  edit('main.py', content => content.replace('env_file = ".env"', 'env_file = "prefix.env"'));
  assert.match(query('GET /api/ping'), /settings prefix may be overridden by env file \(prefix\.env:1\)/);
  edit('main.py', content => content.replace('    class Config:\n        env_file = "prefix.env"\n', ''));
  assert.match(query('GET /api/ping'), /^# complete:/m);
  fs.renameSync(path.join(cwd, 'prefix.env'), path.join(cwd, '.env'));
  assert.match(query('GET /api/ping'), /settings prefix may be overridden by env file \(\.env:1\)/);
});

test('FastAPI reports uncertain registration order when modules share an app', t => {
  const { cwd, edit, query } = wasmProject(t, 'fastapi-review/decorators');
  fs.writeFileSync(path.join(cwd, 'extra.py'), `
from main import app

@app.get("/extra")
def extra():
    return {}
`);
  edit('main.py', content => content + '\nimport extra\n');
  const output = query('GET /above');
  assert.match(output, /registration order across modules unresolved \((main|extra)\.py:\d+\)/);
  assert.doesNotMatch(output, /^# complete:/m);
});
