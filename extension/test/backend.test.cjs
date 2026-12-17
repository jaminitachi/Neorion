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
  edit('package-lock.json', content => content.replaceAll('7.6.18', '11.1.18'));
  const wildcard = query('GET /api/records/wild/example');
  assert.equal(wildcard.match(/# partial: semantics not verified for @nestjs\/core 11/g)?.length, 1);
  // Measured on 11.1.29: `x/*` still requires a segment after `x/` under Express 5.
  assert.match(wildcard, /^\d+ .* WildcardMiddleware /m);
  assert.doesNotMatch(wildcard, /^# complete:/m);
  edit('main.ts', content => content
    .replace("app.setGlobalPrefix('api');", "app.setGlobalPrefix(process.env.PREFIX);")
    .replace('await app.listen(3000);', 'await app.listen(3000);\n  app.use(startup);'));
  const dynamic = query('POST /prefix/records/member/any');
  golden('nest-dynamic', dynamic);
  assert.doesNotMatch(dynamic, /MemberMiddleware|SecondMiddleware|# complete/);
});

test('Nest static URI versions and prefix exclusions retain source evidence', t => {
  const { query, edit } = project(t);
  edit('package-lock.json', content => content.replaceAll('7.6.18', '11.1.18'));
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

test('Nest links earlier middleware of a supplied Express server and reports other HTTP instances as unresolved', t => {
  const { edit, query } = project(t);
  edit('main.ts', content => content
    .replace('import {', "import express from 'express';\nimport { ExpressAdapter } from '@nestjs/platform-express';\nimport {")
    .replace('const app = await NestFactory.create(Root, appOptions);',
      'const server = express();\n  server.use(startup);\n  const app = await NestFactory.create(Root, new ExpressAdapter(server), appOptions);'));
  const target = 'GET /api/records/member/read';
  golden('nest-external-server', query(target));
  // A use between create and init interleaves with the Nest application's own registrations.
  edit('main.ts', content => content.replace('const app = await NestFactory.create(Root, new ExpressAdapter(server), appOptions);',
    'const app = await NestFactory.create(Root, new ExpressAdapter(server), appOptions);\n  server.use(mounted);'));
  assert.match(query(target), /# partial: outer server registration order unresolved: use \(main.ts:\d+\)/);
  edit('main.ts', content => content.replace('\n  server.use(mounted);', ''));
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
    async function serve() {
      const app = await NestFactory.create(Admin);
      await app.listen(3001);
    }
    serve();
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

const imperativeDecorators = path.join(__dirname, 'fixtures/nest-imperative-decorators');
const permLayer = /^\d+ src\/controllers\/\w+\.controller\.ts:\d+ interceptor PermInterceptor \[method; @UseInterceptors; via @Perm; def src\/access\/access\.ts:4\]\nhandler /m;

test('Nest expands a hand-written decorator factory that applies Nest decorators imperatively', t => {
  const { cwd, query, edit } = project(t, imperativeDecorators);
  const records = query('GET /api/v2/tables/:tableId/records');
  assert.match(records, permLayer, records);
  assert.match(records, /interceptor QueryLimitInterceptor \[controller;.*\n\d+ .* interceptor PermInterceptor \[method;/);
  assert.match(records, /^# complete:/m);
  assert.doesNotMatch(records, /not resolved/);
  for (const route of ['GET /api/v1/items/', 'GET /api/v2/items/']) {
    const items = query(route);
    assert.match(items, /guard RateGuard \[controller;.*\n.* guard SessionGuard \[controller;.*\n.* interceptor PermInterceptor \[method;/, items);
    assert.match(items, permLayer);
    assert.doesNotMatch(items, /not resolved/);
  }
  // The same factory as function declarations, adding a guard before the interceptor.
  edit('src/access/access.ts', content => content
    .replace("import { Injectable, SetMetadata, UseInterceptors } from '@nestjs/common';",
      "import { Injectable, SetMetadata, UseGuards, UseInterceptors } from '@nestjs/common';\nimport { PermGuard } from './perm.guard';")
    .replace(/export const Perm =[\s\S]*$/, `export function Perm(permissionName: string, { scope = 'base' }: { scope?: string } = {}) {
  return function (target: any, key?: string, descriptor?: PropertyDescriptor) {
    SetMetadata('permission', permissionName)(target, key, descriptor);
    SetMetadata('scope', scope)(target, key, descriptor);
    UseGuards(PermGuard)(target, key, descriptor);
    UseInterceptors(PermInterceptor)(target, key, descriptor);
  };
}
`));
  fs.writeFileSync(path.join(cwd, 'src/access/perm.guard.ts'), 'export class PermGuard {}\n');
  const guarded = query('GET /api/v2/tables/:tableId/records');
  // Nest order: guards (controller, then method) before interceptors (controller, then method).
  assert.match(guarded, /guard SessionGuard \[controller;.*\n\d+ .* guard PermGuard \[method; @UseGuards; via @Perm; def src\/access\/perm\.guard\.ts:1\]\n\d+ .* interceptor QueryLimitInterceptor \[controller;.*\n\d+ .* interceptor PermInterceptor \[method;/, guarded);
  assert.match(guarded, /^# complete:/m);
});

test('Nest keeps a hand-written decorator with a conditional or unknown inner call partial', t => {
  for (const [replacement, inner] of [
    ['if (scope) UseInterceptors(PermInterceptor)(target, key, descriptor);', /if \(scope\) UseInterceptors/],
    ['UseInterceptors(PermInterceptor)(target, key, descriptor);\n    track(target, key);', /track\(target, key\)/],
    ['UseInterceptors(PermInterceptor)(target);', /UseInterceptors\(PermInterceptor\)\(target\);/],
    ['UseInterceptors(PermInterceptor)(target, key, descriptor);\n    SetMetadata(\'x\', 1)(permissionName, key, descriptor);', /SetMetadata\('x', 1\)\(permissionName/],
  ]) {
    const { edit, query } = project(t, imperativeDecorators);
    edit('src/access/access.ts', content => content
      .replace('UseInterceptors(PermInterceptor)(target, key, descriptor);', replacement)
      .replace('export const Perm =', 'const track = (target: any, key?: string) => {};\n\nexport const Perm ='));
    const output = query('GET /api/v2/tables/:tableId/records');
    assert.match(output, /^# partial: custom decorator Perm not resolved: .*\(src\/controllers\/records\.controller\.ts:10\)$/m, output);
    assert.match(output.match(/^# partial: custom decorator Perm .*$/m)[0], inner);
    assert.doesNotMatch(output, /^# complete:/m);
  }
});

test('Nest keeps a local decorator factory that returns a route decorator partial', t => {
  const { edit, query } = project(t, unseen);
  // The outer @Get from the factory overwrites the route path, which is not modelled.
  edit('main.ts', content => content
    .replace('export class TimeoutInterceptor {', "const ReplaceRoute = () => Get('replacement');\n\nexport class TimeoutInterceptor {")
    .replace("  @Get('uuid/:uuid')\n", "  @ReplaceRoute()\n  @Get('uuid/:uuid')\n"));
  const output = query('GET /items/uuid/:uuid');
  assert.match(output, /# partial: custom decorator ReplaceRoute not resolved/, output);
  assert.doesNotMatch(output, /# complete:/);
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
  // Nest 7.6.18 started LimitPipe before IdPipe for GET /paged/7?limit=5 (last parameter first); the order stays unverified.
  const paged = query('GET /paged/:id');
  assert.match(paged, /pipe LimitPipe \[param; @Query limit;.*\n.* pipe IdPipe \[param; @IntParam id; via @Param;/);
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

const dynamicModules = path.join(__dirname, 'fixtures/nest-dynamic-modules');

test('Nest treats each call of a module\'s own register() as a separate module instance', t => {
  // Nest 11.1.29 (by-reference module keys): AuditModule.register() imported from two feature modules ran its
  // APP_INTERCEPTOR twice per request. One shared binding of the call is one instance.
  const { edit, query } = project(t, dynamicModules);
  edit('main.ts', content => content.replace(', OtherModule.register()]', ']')
    .replace('@Module({ controllers: [HealthController] })', '@Module({ imports: [SettingsModule.forRoot()], controllers: [HealthController] })')
    .replace('imports: [AuthModule.register(), SettingsModule.forRoot()]', 'imports: [AuthModule.register(), SettingsModule.forRoot(), HealthModule]'));
  for (const target of ['GET /config', 'GET /health', 'GET /app']) {
    const result = query(target);
    assert.match(result, /# partial: module imported as more than one module instance \(main.ts:\d+\)/, target);
    assert.doesNotMatch(result, /# complete:/, target);
  }
  edit('main.ts', content => content
    .replace('@Module({ imports: [SettingsModule.forRoot()], controllers: [HealthController] })', 'const Settings = SettingsModule.forRoot();\n\n@Module({ imports: [Settings], controllers: [HealthController] })')
    .replace('imports: [AuthModule.register(), SettingsModule.forRoot(), HealthModule]', 'imports: [AuthModule.register(), Settings, HealthModule]'));
  assert.doesNotMatch(query('GET /config'), /more than one module instance/);
  assert.match(query('GET /config'), /# complete:/);
});

test('Nest keeps the static metadata of modules imported through their own register()', t => {
  const { edit, query } = project(t, dynamicModules);
  // OtherModule.register() returns a dynamic module of another class: not modeled.
  assert.match(query('GET /auth/me'), /# partial: module import unresolved \(main.ts:\d+\)/);
  assert.match(query('GET /health'), /# partial: target unresolved/);
  edit('main.ts', content => content.replace(', OtherModule.register()]', ']'));
  // Async register() with an early return and a sync forRoot() returning { module: this } with
  // plain providers keep the class's controllers and add no global enhancer.
  for (const target of ['GET /auth/me', 'GET /config', 'GET /app']) {
    const result = query(target);
    assert.match(result, /# complete:/, target);
    assert.doesNotMatch(result, /# partial/, target);
  }
  assert.match(query('GET /auth/me'), /handler main.ts:\d+ AuthController.me/);
  // A computed or APP_GUARD provider list in a returned module may add global guards.
  edit('main.ts', content => content.replace('providers: [TokenService, { provide: AUTH_OPTIONS',
    'providers: [{ provide: APP_GUARD, useClass: AuthGuard }, { provide: AUTH_OPTIONS'));
  for (const target of ['GET /auth/me', 'GET /app']) {
    const guarded = query(target);
    assert.match(guarded, /# partial: dynamic module providers may register global enhancers \(main.ts:\d+\)/);
    assert.doesNotMatch(guarded, /# complete:/);
  }
  edit('main.ts', content => content.replace('providers: [{ provide: APP_GUARD, useClass: AuthGuard }, {', 'providers: [...extra(), {')
    + '\nfunction extra() { return [TokenService]; }\n');
  assert.match(query('GET /config'), /# partial: dynamic module providers may register global enhancers/);
  edit('main.ts', content => content.replace('providers: [...extra(), {', 'providers: [{'));
  assert.match(query('GET /config'), /# complete:/);
  // A controller only one branch returns is registered only on that branch.
  edit('main.ts', content => content.replace('return { module: AuthModule };', 'return { module: AuthModule, controllers: [HealthController] };'));
  const branch = query('GET /health');
  assert.match(branch, /# partial: dynamic module metadata depends on runtime \(HealthController\) \(main.ts:\d+\)/);
  assert.doesNotMatch(branch, /# complete:/);
  assert.match(query('GET /config'), /# complete:/);
  // Imports one branch adds can carry global enhancers for every route.
  edit('main.ts', content => content.replace('controllers: [HealthController] };', 'imports: [HealthModule] };'));
  assert.match(query('GET /config'), /# partial: dynamic module metadata depends on runtime \(main.ts:\d+\)/);
  assert.match(query('GET /health'), /handler main.ts:\d+ HealthController.check/);
  edit('main.ts', content => content.replace('return { module: AuthModule, imports: [HealthModule] };', 'return { module: AuthModule };'));
  // The class and its dynamic module are separate instances, each registering the controllers.
  edit('main.ts', content => content.replace('SettingsModule.forRoot()]', 'SettingsModule.forRoot(), AuthModule]'));
  assert.match(query('GET /auth/me'), /# partial: module imported as more than one module instance \(main.ts:\d+\)/);
  edit('main.ts', content => content.replace(', AuthModule]', ']')
    .replace("if (process.env.AUTH_DISABLED) {\n      return { module: AuthModule };", "if (process.env.AUTH_DISABLED) {\n      return AuthModule;"));
  assert.match(query('GET /auth/me'), /# partial: module import unresolved/);
});

const dynamicRegister = path.join(__dirname, 'fixtures/nest-dynamic-register');

test('Nest follows an awaited register() and its loader, and binds the root dynamic module\'s APP_* providers as global layers', t => {
  const { cwd, edit, query } = project(t, dynamicRegister);
  const users = query('GET /users/:id');
  // Middleware, then guards, then interceptors, in the order the returned providers list them.
  assert.match(users, new RegExp([
    '^1 src/main.ts:11 middleware requestLogger \\[app; app.use; def src/request-logger.ts:1\\]',
    '2 src/app.module.ts:26 guard McpDelegationGuard \\[module; APP_GUARD; def src/mcp-delegation.guard.ts:3\\]',
    '3 src/app.module.ts:27 interceptor McpOAuthScopeInterceptor \\[module; APP_INTERCEPTOR; def src/scope.interceptors.ts:3\\]',
    '4 src/app.module.ts:28 interceptor PatScopeInterceptor \\[module; APP_INTERCEPTOR; def src/scope.interceptors.ts:8\\]',
    'handler src/users/users.module.ts:6 UsersController.findOne$'].join('\n'), 'm'), users);
  assert.doesNotMatch(users, /may register global enhancers|module imports? unresolved|module import unresolved/);
  // The setup helper returns at its first guard when the environment is unset, so its app.use never runs.
  assert.doesNotMatch(users, /csrf-origin-check\.ts:\d+ middleware/);
  assert.match(users, /^# assumes ENABLE_CUSTOM_DOMAINS unset -> setupCsrfOriginCheck returns early \(src\/csrf-origin-check.ts:5; env may override\)$/m);
  // A module the loader binds from `await import('./reports/reports.module')`.
  assert.match(query('GET /reports'), /^handler src\/reports\/reports.module.ts:6 ReportsController.list$/m);
  assert.match(query('GET /migration-runs'), /^4 src\/app.module.ts:28 interceptor PatScopeInterceptor /m);

  // Set in the run environment, the first guard falls through and the second (ENABLE_CORS unset) too.
  fs.writeFileSync(path.join(cwd, '.env'), 'ENABLE_CUSTOM_DOMAINS=true\n');
  const enabled = query('GET /users/:id');
  assert.match(enabled, /^2 src\/csrf-origin-check.ts:8 middleware /m, enabled);
  assert.doesNotMatch(enabled, /^2 src\/csrf-origin-check.ts:8 middleware .*\[cond\]$/m);
  assert.match(enabled, /^# assumes ENABLE_CUSTOM_DOMAINS=true -> setupCsrfOriginCheck continues \(src\/csrf-origin-check.ts:5; env may override\)$/m);
  assert.match(enabled, /^# assumes ENABLE_CORS unset -> setupCsrfOriginCheck continues \(src\/csrf-origin-check.ts:6; env may override\)$/m);
  fs.rmSync(path.join(cwd, '.env'));
  // A guard that cannot be decided keeps the layer conditional.
  edit('src/csrf-origin-check.ts', content => content.replace("configService.get<string>('ENABLE_CUSTOM_DOMAINS') !== 'true'", 'Date.now() < 0'));
  const undecided = query('GET /users/:id');
  assert.match(undecided, /^2 src\/csrf-origin-check.ts:8 middleware .*\[cond\]$/m, undecided);
  assert.doesNotMatch(undecided, /ENABLE_CUSTOM_DOMAINS/);
  assert.doesNotMatch(undecided, /# complete:/);
  // A ConfigModule load factory may supply the key, so ConfigService.get is not decided either.
  edit('src/csrf-origin-check.ts', content => content.replace('Date.now() < 0', "configService.get<string>('ENABLE_CUSTOM_DOMAINS') !== 'true'"));
  edit('src/app.module.ts', content => content.replace('ConfigModule.forRoot({ isGlobal: true })',
    "ConfigModule.forRoot({ isGlobal: true, load: [() => ({ ENABLE_CUSTOM_DOMAINS: 'true' })] })"));
  assert.match(query('GET /users/:id'), /^2 src\/csrf-origin-check.ts:8 middleware .*\[cond\]$/m);
  edit('src/app.module.ts', content => content.replace(", load: [() => ({ ENABLE_CUSTOM_DOMAINS: 'true' })]", ''));
  // The same guard in the bootstrap body itself.
  edit('src/main.ts', content => content.replace('  app.use(requestLogger);\n',
    "  if (configService.get('REQUEST_LOGS', 'off') === 'off') return;\n  app.use(requestLogger);\n"));
  const bootstrap = query('GET /users/:id');
  assert.doesNotMatch(bootstrap, /middleware requestLogger/);
  assert.match(bootstrap, /^# assumes REQUEST_LOGS unset -> bootstrap returns early \(src\/main.ts:11; env may override\)$/m);
  edit('src/main.ts', content => content.replace("  if (configService.get('REQUEST_LOGS', 'off') === 'off') return;\n", ''));

  // Without environment reads the answer is complete: the dynamic providers leave nothing unresolved.
  edit('src/main.ts', content => content.replace('  setupCsrfOriginCheck(app, configService);\n', ''));
  edit('src/app.module.ts', content => content.replace("      ...(process.env.ENABLE_DEBUG_ROUTES === 'true' ? [DebugModule] : []),\n", ''));
  const complete = query('GET /users/:id');
  assert.match(complete, /^# complete:/m, complete);
  assert.match(complete, /^2 src\/app.module.ts:\d+ guard McpDelegationGuard /m);
  // `return { ...base, providers }` and a const object that is only returned read the same.
  edit('src/app.module.ts', content => content.replace('    return {\n      module: AppModule,\n      imports:',
    '    const base = { module: AppModule };\n    const dynamic = {\n      ...base,\n      imports:').replace('      ],\n    };\n', '      ],\n    };\n    return dynamic;\n'));
  const spread = query('GET /users/:id');
  assert.match(spread, /^2 src\/app.module.ts:\d+ guard McpDelegationGuard /m, spread);
  assert.match(spread, /^# complete:/m, spread);

  // A loader whose result cannot be followed leaves the imports partial, never complete.
  edit('src/app-module.loader.ts', content => content.replace('    return [UsersModule, ReportsModule];',
    "    return require('fs').readdirSync(__dirname).map((file: string) => require(file).default);"));
  const unresolved = query('GET /migration-runs');
  assert.match(unresolved, /^# partial: dynamic module imports unresolved \(src\/app.module.ts:16\)$/m, unresolved);
  assert.doesNotMatch(unresolved, /# complete:/);
  assert.match(unresolved, /guard McpDelegationGuard/);
});

// Replaces the dynamic-register fixture's sources with `files`.
function dynamicRegisterProject(t, files) {
  const result = project(t, dynamicRegister);
  fs.rmSync(path.join(result.cwd, 'src'), { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(result.cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(result.cwd, file), content);
  }
  return result;
}

test('Nest orders global enhancers by module insertion: a dynamic module\'s imports before the static imports they bring', t => {
  const { edit, query } = dynamicRegisterProject(t, {
    'src/main.ts': [
      "import { NestFactory } from '@nestjs/core';",
      "import { AppModule } from './app.module';",
      'async function bootstrap() {',
      '  const app = await NestFactory.create(await AppModule.register({ IS_GET_CONTEXT: false }));',
      '  await app.listen(3000);',
      '}',
      'bootstrap();', ''].join('\n'),
    'src/core.module.ts': [
      "import { CanActivate, DynamicModule, Injectable, Module } from '@nestjs/common';",
      "import { APP_GUARD } from '@nestjs/core';",
      '@Injectable() export class JwtAuthGuard implements CanActivate { canActivate() { return true; } }',
      '@Module({ providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }] }) export class AuthModule {}',
      '@Module({ imports: [AuthModule] }) export class CoreModule {',
      '  static forRoot(): DynamicModule { return { module: CoreModule, imports: [AuthModule] }; }',
      '}', ''].join('\n'),
    'src/users.module.ts': [
      "import { CanActivate, Controller, Get, Injectable, Module, Param } from '@nestjs/common';",
      "import { APP_GUARD } from '@nestjs/core';",
      '@Injectable() export class RolesGuard implements CanActivate { canActivate() { return true; } }',
      "@Controller('users') export class UsersController { @Get(':id') findOne(@Param('id') id: string) { return id; } }",
      '@Module({ controllers: [UsersController], providers: [{ provide: APP_GUARD, useClass: RolesGuard }] })',
      'export class UsersModule {}', ''].join('\n'),
    'src/app-module.loader.ts': [
      "import { CoreModule } from './core.module';",
      "import { UsersModule } from './users.module';",
      'export class AppModuleLoader {',
      '  static async loadModules(configs: { IS_GET_CONTEXT: boolean }) {',
      '    if (configs.IS_GET_CONTEXT) return [];',
      '    return [CoreModule, UsersModule];',
      '  }',
      '}', ''].join('\n'),
    'src/app.module.ts': [
      "import { DynamicModule, Module } from '@nestjs/common';",
      "import { AppModuleLoader } from './app-module.loader';",
      '@Module({})',
      'export class AppModule {',
      '  static async register(configs: { IS_GET_CONTEXT: boolean }): Promise<DynamicModule> {',
      '    const modules = await AppModuleLoader.loadModules(configs);',
      '    return { module: AppModule, imports: [...modules] };',
      '  }',
      '}', ''].join('\n'),
  });
  const guards = output => output.match(/guard \w+/g);
  // Inserting AppModule inserts CoreModule and UsersModule; AuthModule comes when the scan reaches CoreModule.
  const inserted = query('GET /users/:id');
  assert.deepEqual(guards(inserted), ['guard RolesGuard', 'guard JwtAuthGuard'], inserted);
  assert.match(inserted, /^# complete:/m);
  // Imported statically, the modules are inserted as the scan reaches them, depth-first.
  edit('src/app.module.ts', content => content.replace("import { AppModuleLoader } from './app-module.loader';",
    "import { CoreModule } from './core.module';\nimport { UsersModule } from './users.module';")
    .replace('@Module({})', '@Module({ imports: [CoreModule, UsersModule] })')
    .replace('    const modules = await AppModuleLoader.loadModules(configs);\n', '').replace('imports: [...modules]', 'imports: []'));
  const scanned = query('GET /users/:id');
  assert.deepEqual(guards(scanned), ['guard JwtAuthGuard', 'guard RolesGuard'], scanned);
  assert.match(scanned, /^# complete:/m);
  // A dynamic module among dynamic imports inserts its own imports interleaved with its siblings: undecided.
  edit('src/app.module.ts', content => content.replace('@Module({ imports: [CoreModule, UsersModule] })', '@Module({})')
    .replace('imports: []', 'imports: [CoreModule.forRoot(), UsersModule]'));
  const nested = query('GET /users/:id');
  assert.match(nested, /^# partial: dynamic module import order unresolved \(src\/app.module.ts:\d+\)$/m, nested);
  assert.doesNotMatch(nested, /# complete:/);
});

test('Nest leaves a dynamic module\'s forwardRef or un-awaited pending imports unordered and inserts settled ones in place', t => {
  const { edit, query } = dynamicRegisterProject(t, {
    'src/main.ts': [
      "import { NestFactory } from '@nestjs/core';",
      "import { AppModule } from './app.module';",
      'async function bootstrap() {',
      '  const app = await NestFactory.create(await AppModule.register());',
      '  await app.listen(3000);',
      '}',
      'bootstrap();', ''].join('\n'),
    'src/auth.module.ts': [
      "import { CanActivate, DynamicModule, Injectable, Module, forwardRef } from '@nestjs/common';",
      "import { APP_GUARD } from '@nestjs/core';",
      "import { UsersModule } from './users.module';",
      '@Injectable() export class JwtAuthGuard implements CanActivate { canActivate() { return true; } }',
      '@Module({ imports: [forwardRef(() => UsersModule)], providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }] })',
      'export class AuthModule {',
      '  static async register(): Promise<DynamicModule> {',
      '    return { module: AuthModule };',
      '  }',
      '}', ''].join('\n'),
    'src/users.module.ts': [
      "import { CanActivate, Controller, Get, Injectable, Module, forwardRef } from '@nestjs/common';",
      "import { APP_GUARD } from '@nestjs/core';",
      "import { AuthModule } from './auth.module';",
      '@Injectable() export class RolesGuard implements CanActivate { canActivate() { return true; } }',
      "@Controller('users') export class UsersController { @Get() list() { return []; } }",
      '@Module({ imports: [forwardRef(() => AuthModule)], controllers: [UsersController], providers: [{ provide: APP_GUARD, useClass: RolesGuard }] })',
      'export class UsersModule {}', ''].join('\n'),
    'src/app.module.ts': [
      "import { DynamicModule, Module, forwardRef } from '@nestjs/common';",
      "import { AuthModule } from './auth.module';",
      "import { UsersModule } from './users.module';",
      '@Module({})',
      'export class AppModule {',
      '  static async register(): Promise<DynamicModule> {',
      '    return { module: AppModule, imports: [forwardRef(() => AuthModule), UsersModule] };',
      '  }',
      '}', ''].join('\n'),
  });
  const guards = output => output.match(/guard \w+/g);
  // Where a forwardRef entry is inserted depends on the Nest version (11.1.29 keys it twice, 11.2+ awaits it after
  // its synchronous siblings): undecided, never complete.
  const forward = query('GET /users');
  assert.match(forward, /^# partial: dynamic module import order unresolved \(src\/app.module.ts:\d+\)$/m, forward);
  assert.doesNotMatch(forward, /# complete:/);
  // An async register() that never awaits returns a settled Promise: still inserted in its place. (UsersModule stops
  // importing AuthModule, which would otherwise be a second AuthModule instance besides the dynamic one.)
  edit('src/app.module.ts', content => content.replace('forwardRef(() => AuthModule)', 'AuthModule.register()'));
  edit('src/users.module.ts', content => content.replace('imports: [forwardRef(() => AuthModule)], ', ''));
  const settled = query('GET /users');
  assert.deepEqual(guards(settled), ['guard JwtAuthGuard', 'guard RolesGuard'], settled);
  assert.match(settled, /^# complete:/m, settled);
  // One that awaits settles after its synchronous siblings are inserted (Promise.all): undecided, never complete.
  edit('src/auth.module.ts', content => content.replace('    return { module: AuthModule };',
    "    await import('node:path');\n    return { module: AuthModule };"));
  const pending = query('GET /users');
  assert.match(pending, /^# partial: dynamic module import order unresolved \(src\/app.module.ts:\d+\)$/m, pending);
  assert.doesNotMatch(pending, /# complete:/);
});

test('Nest leaves a lone forwardRef import of a dynamic module unordered beside the same static import', t => {
  const { query } = dynamicRegisterProject(t, {
    'src/main.ts': [
      "import { NestFactory } from '@nestjs/core';",
      "import { AppModule } from './app.module';",
      'async function bootstrap() {',
      '  const app = await NestFactory.create(AppModule);',
      '  await app.listen(3000);',
      '}',
      'bootstrap();', ''].join('\n'),
    'src/auth.module.ts': [
      "import { CanActivate, DynamicModule, Global, Injectable, Module, forwardRef } from '@nestjs/common';",
      "import { APP_GUARD } from '@nestjs/core';",
      "import { UsersModule } from './users.module';",
      '@Injectable() export class JwtAuthGuard implements CanActivate { canActivate() { return true; } }',
      '@Global()',
      '@Module({})',
      'export class AuthModule {',
      '  static forRoot(): DynamicModule {',
      '    return { module: AuthModule, imports: [forwardRef(() => UsersModule)], providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }] };',
      '  }',
      '}', ''].join('\n'),
    'src/users.module.ts': [
      "import { Controller, Get, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';",
      'export function auditMiddleware(req: any, res: any, next: () => void) { next(); }',
      "@Controller('users') export class UsersController { @Get() list() { return []; } }",
      '@Module({ controllers: [UsersController] })',
      'export class UsersModule implements NestModule {',
      '  configure(consumer: MiddlewareConsumer) { consumer.apply(auditMiddleware).forRoutes(UsersController); }',
      '}', ''].join('\n'),
    'src/app.module.ts': [
      "import { Module } from '@nestjs/common';",
      "import { AuthModule } from './auth.module';",
      "import { UsersModule } from './users.module';",
      '@Module({ imports: [AuthModule.forRoot(), UsersModule] })',
      'export class AppModule {}', ''].join('\n'),
  });
  // Nest 11.1.29 keys the forwardRef wrapper and UsersModule apart (its middleware runs twice); 11.2+ inserts it later.
  const output = query('GET /users');
  assert.match(output, /^# partial: dynamic module import order unresolved \(src\/auth.module.ts:\d+\)$/m, output);
  assert.doesNotMatch(output, /# complete:/);
});

test('Nest leaves an options parameter unbound when the method or the caller may change it before it is read', t => {
  const { edit, query } = dynamicRegisterProject(t, {
    'src/main.ts': [
      "import { NestFactory } from '@nestjs/core';",
      "import { AppModule } from './app.module';",
      'async function bootstrap() {',
      '  const app = await NestFactory.create(AppModule.register());',
      '  await app.listen(3000);',
      '}',
      'bootstrap();', ''].join('\n'),
    'src/app.module.ts': [
      "import { CanActivate, Controller, DynamicModule, Get, Injectable, Module } from '@nestjs/common';",
      "import { APP_GUARD } from '@nestjs/core';",
      '@Injectable() export class AuthGuard implements CanActivate { canActivate() { return true; } }',
      "@Controller() export class UsersController { @Get('users') list() { return []; } }",
      'function withDefaults(options: { enableAuth?: boolean }) { return options; }',
      '@Module({ controllers: [UsersController] })',
      'export class AppModule {',
      '  static register(options: { enableAuth?: boolean } = {}): DynamicModule {',
      '    options.enableAuth ??= true;',
      '    return {',
      '      module: AppModule,',
      '      providers: [',
      '        ...(options.enableAuth ? [{ provide: APP_GUARD, useClass: AuthGuard }] : []),',
      '      ],',
      '    };',
      '  }',
      '}', ''].join('\n'),
  });
  const partial = (output, label) => {
    assert.doesNotMatch(output, /# complete:/, label);
    assert.match(output, /^# partial: dynamic module providers may register global enhancers \(src\/app.module.ts:\d+\)$/m, label);
  };
  // A field the method sets before reading it.
  partial(query('GET /users'), 'field write');
  // An argument passed where it may be changed (Object.assign is not project code).
  edit('src/app.module.ts', content => content.replace('options.enableAuth ??= true;', 'Object.assign(options, { enableAuth: true });'));
  partial(query('GET /users'), 'Object.assign');
  // Passed to a project helper that only reads it, the default `{}` still decides the branch.
  edit('src/app.module.ts', content => content.replace('Object.assign(options, { enableAuth: true });', 'withDefaults(options);'));
  const read = query('GET /users');
  assert.doesNotMatch(read, /guard AuthGuard/, read);
  assert.match(read, /^# complete:/m, read);
  // A const at the call site changed before the call.
  edit('src/app.module.ts', content => content.replace('    withDefaults(options);\n', ''));
  edit('src/main.ts', content => content.replace('  const app = await NestFactory.create(AppModule.register());',
    '  const opts = { enableAuth: false };\n  opts.enableAuth = true;\n  const app = await NestFactory.create(AppModule.register(opts));'));
  partial(query('GET /users'), 'call-site write');
  // Only read, the const decides the branch.
  edit('src/main.ts', content => content.replace('  opts.enableAuth = true;\n', ''));
  const decided = query('GET /users');
  assert.doesNotMatch(decided, /guard AuthGuard/, decided);
  assert.match(decided, /^# complete:/m, decided);
  edit('src/main.ts', content => content.replace('{ enableAuth: false }', '{ enableAuth: true }'));
  assert.match(query('GET /users'), /^1 src\/app.module.ts:\d+ guard AuthGuard /m);
});

test('Nest keeps dynamic module lists built with push() partial', t => {
  const { edit, query } = project(t, dynamicModules);
  const use = module => edit('main.ts', content => content.replace(/OtherModule\.register\(\)\]|\w+Module\.forRoot\(true\)\]|ListModule\.forRoot\(\)\]/, `${module}]`));
  // A const list that is only read keeps its initializer.
  use('ListModule.forRoot()');
  for (const target of ['GET /config', 'GET /app']) assert.match(query(target), /# complete:/, target);
  // providers.push({ provide: APP_GUARD, ... }) on one branch adds a global guard.
  use('PushModule.forRoot(true)');
  for (const target of ['GET /config', 'GET /app']) {
    const result = query(target);
    assert.match(result, /# partial: dynamic module providers may register global enhancers \(main.ts:\d+\)/, target);
    assert.doesNotMatch(result, /# complete:/, target);
  }
  // imports.push(GuardModule) imports a module registering a global guard.
  use('ImportsModule.forRoot(true)');
  for (const target of ['GET /config', 'GET /app']) {
    const result = query(target);
    assert.match(result, /# partial: dynamic module metadata depends on runtime \(main.ts:\d+\)/, target);
    assert.doesNotMatch(result, /# complete:/, target);
  }
  // A returned object changed through Object.assign is not modeled.
  use('AssignedModule.forRoot(true)');
  assert.match(query('GET /config'), /# partial: module import unresolved \(main.ts:\d+\)/);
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

const fastifyChain = path.join(__dirname, 'fixtures/nest-fastify-chain');

// Partial reasons other than the Fastify adapter itself and the adapter package version.
function fastifyPartials(output) {
  return (output.match(/^# partial: .*$/gm) ?? []).filter(line => !/custom or Fastify HTTP adapter|platform-express version unknown/.test(line));
}

test('Nest follows Fastify instance chains reached through the application', t => {
  const { edit, query } = project(t, fastifyChain);
  const read = query('GET /items/:id');
  // Runtime order (Nest 10.4.22/fastify 4.28.1 and Nest 11.1.29/fastify 5.11.0): onRequest hooks
  // added before create, Nest middleware (middie), onRequest hooks and CORS added after create in
  // call order, preHandler hooks, then guards, interceptors and pipes.
  assert.match(read, /^1 main.ts:25 middleware stamp \[app; fastify addHook "onRequest"; def hooks.ts:1\]\n2 main.ts:19 middleware trace \[module; forRoutes Items at main.ts:19; def hooks.ts:3\]\n3 main.ts:37 middleware audit \[app; fastify addHook "onRequest"; def hooks.ts:2\]\n4 main.ts:38 middleware cors \[app; enableCors\]\n5 main.ts:32 middleware preHandler hook \[app; fastify addHook "preHandler"; def main.ts:32\]\n6 main.ts:45 guard AdminGuard\(new\) \[app; useGlobalGuards; def hooks.ts:5\] \[cond\]\n7 main.ts:9 guard AuthGuard \[method; @UseGuards; def hooks.ts:4\]\n8 main.ts:39 interceptor TimingInterceptor\(new\) \[app; useGlobalInterceptors; def hooks.ts:6\]\nhandler main.ts:10 Items.show$/m);
  // Only the guarded registration is conditional: the return inside the process.on callback
  // leaves that callback, not bootstrap.
  assert.deepEqual(fastifyPartials(read), ['# partial: conditional registration (main.ts:45)']);
  assert.doesNotMatch(read, /getHttpAdapter|call chain unresolved|conditional application initialization|# complete:/);
  assert.match(query('POST /items'), /^7 main.ts:39 interceptor TimingInterceptor\(new\) .*\n8 main.ts:40 pipe TrimPipe\(new\) .*\nhandler main.ts:13 Items.create$/m);
  // The same callback as an arrow function, and registrations inside a function expression.
  edit('main.ts', content => content.replace('function (reason) {', 'reason => {')
    .replace('  if (process.env.ADMIN_ONLY)', '  setImmediate(function () { app.useGlobalPipes(new TrimPipe()); });\n  if (process.env.ADMIN_ONLY)'));
  assert.deepEqual(fastifyPartials(query('GET /items/:id')),
    ['# partial: conditional registration (main.ts:45)', '# partial: conditional registration (main.ts:46)']);
  edit('main.ts', content => content.replace('  setImmediate(function () { app.useGlobalPipes(new TrimPipe()); });\n', '')
    .replace('  if (process.env.ADMIN_ONLY)', '  if (process.env.DRY) return;\n  if (process.env.ADMIN_ONLY)'));
  // Unset, DRY does not take the return, so listen() still runs; a guard that cannot be decided keeps it conditional.
  const dry = query('GET /items/:id');
  assert.match(dry, /^# assumes DRY unset -> bootstrap continues \(main.ts:45; env may override\)$/m);
  assert.doesNotMatch(dry, /conditional application initialization/);
  edit('main.ts', content => content.replace('  if (process.env.DRY) return;\n', '  if (Date.now() < 0) return;\n'));
  assert.match(query('GET /items/:id'), /# partial: conditional application initialization \(main.ts:47\)/);
  edit('main.ts', content => content.replace('  if (Date.now() < 0) return;\n', ''));
  // A conditional chain keeps its hook partial.
  edit('main.ts', content => content.replace('  app\n    .getHttpAdapter()', '  if (process.env.PRE) app\n    .getHttpAdapter()'));
  const cond = query('GET /items/:id');
  assert.match(cond, /# partial: conditional Fastify hook \(main.ts:27\)/);
  assert.match(cond, /^5 main.ts:32 middleware preHandler hook .*\[cond\]$/m);
  edit('main.ts', content => content.replace('  if (process.env.PRE) app\n', '  app\n'));
  // A cast receiver, instance methods that return the instance, and a hook after enableCors.
  edit('main.ts', content => content.replace('  app.enableCors();\n', `  (app as NestFastifyApplication).getHttpAdapter().getInstance()
    .addContentTypeParser('text/plain', (request, body, done) => done(null, body))
    .setErrorHandler((error, request, reply) => reply.send(error));
  app.enableCors();
  fastify.addHook('onRequest', trace);
`));
  const cast = query('GET /items/:id');
  assert.match(cast, /^3 main.ts:37 middleware audit .*\n4 main.ts:41 middleware cors \[app; enableCors\]\n5 main.ts:42 middleware trace \[app; fastify addHook "onRequest"; def hooks.ts:3\]\n6 main.ts:32 middleware preHandler hook /m);
  assert.match(cast, /^# not shown: Fastify error and not-found handlers \(error path\)$/m);
  assert.deepEqual(fastifyPartials(cast), ['# partial: conditional registration (main.ts:49)']);
  // Anything else on the instance stays partial at its site.
  const partial = (from, to, reason) => {
    edit('main.ts', content => content.replace(from, to));
    assert.match(query('GET /items/:id'), reason);
    edit('main.ts', content => content.replace(to, from));
  };
  const hook = "fastify.addHook('onRequest', audit);";
  partial(hook, `${hook}\n  fastify.register(() => undefined);`, /# partial: Fastify plugin registration unresolved \(main.ts:38\)/);
  partial(hook, "fastify.addHook('onRequest', audit).get('/raw', () => 'x');", /# partial: Fastify instance call get unresolved \(main.ts:37\)/);
  partial(hook, "fastify.addHook(process.env.HOOK as 'onRequest', audit);", /# partial: Fastify hook unresolved \(main.ts:37\)/);
  partial(hook, "fastify.addHook('onRequest', [audit][0]);", /# partial: Fastify hook unresolved \(main.ts:37\)/);
  partial(hook, `${hook}\n  Object.freeze(fastify);`, /# partial: Fastify instance use unresolved \(main.ts:38\)/);
  partial('const fastify = app', 'let fastify = app', /# partial: Fastify instance use unresolved \(main.ts:36\)/);
  partial("  await app.listen(3000, '0.0.0.0');", `  await app.listen(3000, '0.0.0.0');\n  fastify.addHook('onRequest', trace);`,
    /# partial: application registration after listen\/init: addHook \(main.ts:51\)/);
  // A hook added in a setup helper: its order relative to enableCors and to hooks in bootstrap is not modelled.
  edit('main.ts', content => content.replace('async function bootstrap() {', `async function setupHooks(target: NestFastifyApplication) {
  target.getHttpAdapter().getInstance().addHook('onRequest', trace);
}

async function bootstrap() {`));
  partial('  app.enableCors();', '  await setupHooks(app);\n  app.enableCors();', /# partial: Fastify CORS order relative to hooks unresolved \(main.ts:30\)/);
  partial('  app.enableCors();', '  await setupHooks(app);', /# partial: Fastify hook order after NestFactory.create unresolved \(main.ts:30\)/);
  // Rows whose relative order is not known are marked, and the answer stays partial.
  edit('main.ts', content => content.replace('  app.enableCors();', '  await setupHooks(app);\n  app.enableCors();'));
  const unordered = query('GET /items/:id');
  assert.match(unordered, /middleware cors \[app; enableCors\] \[unordered\]$/m, unordered);
  assert.match(unordered, /middleware trace \[app; fastify addHook "onRequest"; def hooks.ts:3\] \[unordered\]$/m, unordered);
  assert.doesNotMatch(unordered, /# complete:/);
  edit('main.ts', content => content.replace('  await setupHooks(app);\n  app.enableCors();', '  app.enableCors();'));
});

function packagesProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-nest-packages-'));
  const cwd = path.join(root, 'app');
  fs.cpSync(path.join(__dirname, 'fixtures/nest-packages'), cwd, { recursive: true });
  // Fixture packages live outside node_modules so git keeps them.
  fs.renameSync(path.join(cwd, 'packages'), path.join(cwd, 'node_modules'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });
  const edit = (file, transform) => {
    const absolute = path.join(cwd, file);
    fs.writeFileSync(absolute, transform(fs.readFileSync(absolute, 'utf8')));
  };
  const query = target => run('query', 'wrappers', target)
    .replace(/^Project: .*\n/m, '').replace(/\(index \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z, /, '(index <timestamp>, ');
  return { cwd, edit, query };
}

test('Nest metadata-only decorators add no layer and stay complete', t => {
  const { query } = packagesProject(t);
  golden('nest-metadata', query('GET /items/read'));
  const guarded = query('GET /items/guarded');
  assert.match(guarded, /^1 main\.ts:\d+ guard RoleGuard \[method; @UseGuards; via @Guarded; def main\.ts:\d+\]$/m);
  assert.match(guarded, /^# complete:/m);
  const opaque = query('POST /items/opaque');
  assert.match(opaque, /^# partial: custom decorator Opaque not resolved \(main\.ts:\d+\)$/m);
  // Keys Nest reads itself (__guards__, __interceptors__, __pipes__) and keys that are not
  // literals are not metadata-only: the decorator stays unresolved.
  for (const [target, decorator] of [['GET /items/sneaky', 'Sneaky'], ['GET /items/direct', 'SetMetadata'],
    ['GET /items/intercepted', 'Intercepted'], ['GET /items/keyed', 'Keyed'],
    // applyDecorators around a route-method decorator can rewrite the route: not modeled.
    ['GET /items/reported', 'Alias'], ['GET /items/routed', 'Routed'], ['GET /zone/x', 'Area']]) {
    const output = query(target);
    assert.match(output, new RegExp(`^# partial: custom decorator ${decorator} not resolved \\(main\\.ts:\\d+\\)$`, 'm'), target);
    assert.doesNotMatch(output, /^# complete:/m, target);
  }
});

test('Nest modules from installed packages are inert only when their JavaScript binds no HTTP layer', t => {
  const { cwd, edit, query } = packagesProject(t);
  const target = 'GET /items/read';
  // Feature is imported directly next to an inert InertModule.register({}).
  assert.match(query(target), /^handler main\.ts:\d+ Items\.read$/m);
  const imports = 'imports: [InertModule, InertModule.register({}), Feature, TypedModule]';
  const withModule = module => edit('main.ts', content => content.replace(/imports: \[InertModule, [^\n]*\] \}\)\nclass Inert/,
    `${imports.slice(0, -1)}${module ? `, ${module}` : ''}] })\nclass Inert`));
  for (const [module, reason] of [
    ['HookedModule', 'module import unresolved'],
    ['WrapperModule', 'module import unresolved'],
    ['MissingModule', 'module import unresolved'],
    // package.json main is inert, but Node loads exports["."].require, which registers APP_GUARD.
    ['ExportsModule', 'module import unresolved'],
    // A relative require that leaves the package.
    ['EscapeModule', 'module import unresolved'],
    // ApplicationConfig.addGlobalGuard and HttpAdapterHost.getInstance().use(...).
    ['GlobalModule', 'module import unresolved'],
    ['AdapterModule', 'module import unresolved'],
    // A package without Nest dependencies re-exporting a Nest-aware package's module.
    ['ReexportModule', 'module import unresolved'],
    // Nest-aware packages that require each other, in both orders.
    ['BModule', 'module import unresolved'],
    ['AModule, BModule', 'module import unresolved'],
    ['BModule, AModule', 'module import unresolved'],
    ['InertModule.register(options())', 'dynamic module options unresolved'],
    ['InertModule.register({ providers: [{ provide: APP_GUARD, useClass: RoleGuard }] })', 'dynamic module options unresolved'],
    ['InertModule.register({ useFactory: () => ({}) })', 'dynamic module options unresolved'],
    // Review round 5: register() may forward options.imports only conditionally (a feature flag).
    ['InertModule.register({ imports: [Feature] })', 'dynamic module options unresolved'],
  ]) {
    withModule(module);
    const output = query(target);
    assert.match(output, new RegExp(`^# partial: ${reason} \\(main\\.ts:\\d+\\)$`, 'm'), module);
    assert.doesNotMatch(output, /^# complete:/m, module);
  }
  withModule("InertModule.register({ name: 'x', retries: 3, flags: [true], env: process.env.MODE })");
  assert.match(query(target), /^# complete:/m);
  withModule('');
  assert.match(query(target), /^# complete:/m);
  // A symlinked file inside the package is not followed.
  const lib = path.join(cwd, 'node_modules/inert-mod/lib');
  fs.symlinkSync(path.join(cwd, 'node_modules/plain-lib/index.js'), path.join(lib, 'linked.js'));
  fs.appendFileSync(path.join(lib, 'index.js'), 'require("./linked");\n');
  assert.match(query(target), /^# partial: module import unresolved \(main\.ts:\d+\)$/m);
  fs.writeFileSync(path.join(lib, 'index.js'), fs.readFileSync(path.join(lib, 'index.js'), 'utf8').replace('require("./linked");\n', ''));
  fs.unlinkSync(path.join(lib, 'linked.js'));
  assert.match(query(target), /^# complete:/m);
  // A JavaScript-only edit (no package.json or lockfile change) refreshes the cached index.
  fs.appendFileSync(path.join(cwd, 'node_modules/typed-mod/index.js'),
    '\nconst { APP_GUARD } = require("@nestjs/core");\nrequire("@nestjs/common").Module({ providers: [{ provide: APP_GUARD, useValue: {} }] })(exports.TypedModule);\n');
  const edited = query(target);
  assert.match(edited, /^# partial: module (?:import|metadata) unresolved \(main\.ts:\d+\)$/m);
  assert.doesNotMatch(edited, /^# complete:/m);
});

test('Nest package scans follow every file Node can load, including dependencies', t => {
  const { cwd, edit, query } = packagesProject(t);
  const target = 'GET /items/read';
  const original = fs.readFileSync(path.join(cwd, 'main.ts'), 'utf8');
  const withPackage = (name, specifier) => edit('main.ts', () => `import { ${name} } from '${specifier}';\n` +
    original.replace(/imports: \[InertModule, [^\n]*\] \}\)\nclass Inert/,
      `imports: [InertModule, InertModule.register({}), Feature, TypedModule, ${name}] })\nclass Inert`));
  const partial = label => {
    const output = query(target);
    assert.match(output, /^# partial: module import unresolved \(main\.ts:\d+\)$/m, label);
    assert.doesNotMatch(output, /^# complete:/m, label);
  };
  for (const [name, specifier] of [
    // A dependency registering APP_GUARD whose manifest declares Nest only as a devDependency,
    // and a hoisted dependency the re-exporting package does not declare at all.
    ['DevWrapModule', 'dev-wrap'], ['BareWrapModule', 'bare-wrap'],
    // Loads the scan cannot follow: an aliased require and createRequire.
    ['AliasModule', 'alias-mod'], ['CreateModule', 'create-mod'],
    // require("./lib") loads lib/real.js through lib/package.json main, not lib/index.js.
    ['DirModule', 'dir-mod'],
    // Computed access to @nestjs/core, and a configure(consumer) with a computed forRoutes.
    ['ComputedModule', 'computed-mod'], ['ConsumerModule', 'consumer-mod'],
    // Review round 5: a package registering its own guarded controller (compiled decorators).
    ['RouteModule', 'route-mod'],
  ]) {
    withPackage(name, specifier);
    partial(name);
  }
  // A dependency and a directory main that are scanned and inert keep the answer complete.
  withPackage('DeepModule', 'deep-mod');
  assert.match(query(target), /^# complete:/m);
  // Retargeting a package link from an inert copy to a hooked one refreshes the cached answer.
  const modules = path.join(cwd, 'node_modules');
  fs.cpSync(path.join(modules, 'deep-mod'), path.join(modules, '.store/inert'), { recursive: true });
  fs.cpSync(path.join(modules, 'deep-mod'), path.join(modules, '.store/hooked'), { recursive: true });
  fs.appendFileSync(path.join(modules, '.store/hooked/lib/main.js'),
    'require("@nestjs/common").Module({ providers: [{ provide: require("@nestjs/core").APP_GUARD, useValue: {} }] })(exports);\n');
  fs.rmSync(path.join(modules, 'deep-mod'), { recursive: true });
  fs.symlinkSync(path.join(modules, '.store/inert'), path.join(modules, 'deep-mod'));
  assert.match(query(target), /^# complete:/m);
  fs.unlinkSync(path.join(modules, 'deep-mod'));
  fs.symlinkSync(path.join(modules, '.store/hooked'), path.join(modules, 'deep-mod'));
  partial('retargeted link');
  fs.unlinkSync(path.join(modules, 'deep-mod'));
  fs.symlinkSync(path.join(modules, '.store/inert'), path.join(modules, 'deep-mod'));
  assert.match(query(target), /^# complete:/m);
  // Review round 3: a nearer node_modules/plain-lib without package.json is what Node loads for
  // inert-mod's require("plain-lib"), and it registers APP_GUARD.
  const nearer = path.join(modules, 'inert-mod/node_modules/plain-lib');
  fs.mkdirSync(nearer, { recursive: true });
  fs.writeFileSync(path.join(nearer, 'index.js'), 'const { APP_GUARD } = require("@nestjs/core");\n' +
    'require("@nestjs/common").Module({ providers: [{ provide: APP_GUARD, useValue: {} }] })(class Shadow {});\n');
  partial('nearer copy without package.json');
  fs.rmSync(path.join(modules, 'inert-mod/node_modules'), { recursive: true });
  assert.match(query(target), /^# complete:/m);
  // eval("require") loads through Node's require; the package is not inert.
  fs.appendFileSync(path.join(modules, 'typed-mod/index.js'), '\nexports.lib = eval("require")("plain-lib");\n');
  const evaluated = query(target);
  assert.match(evaluated, /^# partial: module (?:import|metadata) unresolved \(main\.ts:\d+\)$/m, 'eval require');
  assert.doesNotMatch(evaluated, /^# complete:/m, 'eval require');
});

test('Nest workspace packages shipping TypeScript source are not inert', t => {
  // Review round 4: node_modules/@acme/auth links to a workspace package whose main is
  // src/index.ts; forRoot() in src/auth.module.ts registers APP_GUARD.
  const { cwd, edit, query } = packagesProject(t);
  const target = 'GET /items/read';
  const auth = path.join(cwd, 'workspace/auth');
  fs.mkdirSync(path.join(auth, 'src'), { recursive: true });
  fs.writeFileSync(path.join(auth, 'src/index.ts'), "export * from './auth.module';\n");
  fs.writeFileSync(path.join(auth, 'src/auth.module.ts'), "import { DynamicModule, Module } from '@nestjs/common';\n" +
    "import { APP_GUARD } from '@nestjs/core';\nclass AuthGuard { canActivate() { return true; } }\n" +
    '@Module({})\nexport class AuthModule {\n  static forRoot(): DynamicModule {\n' +
    '    return { module: AuthModule, providers: [{ provide: APP_GUARD, useClass: AuthGuard }] };\n  }\n}\n');
  fs.mkdirSync(path.join(cwd, 'node_modules/@acme'), { recursive: true });
  fs.symlinkSync(auth, path.join(cwd, 'node_modules/@acme/auth'));
  const original = fs.readFileSync(path.join(cwd, 'main.ts'), 'utf8');
  edit('main.ts', () => "import { AuthModule } from '@acme/auth';\n" +
    original.replace(/imports: \[InertModule, [^\n]*\] \}\)\nclass Inert/,
      'imports: [InertModule, InertModule.register({}), Feature, TypedModule, AuthModule.forRoot()] })\nclass Inert'));
  for (const [label, manifest] of [
    ['main src/index.ts', { name: '@acme/auth', version: '0.0.0', main: './src/index.ts', peerDependencies: { '@nestjs/common': '*' } }],
    ['main ts, types d.ts', { name: '@acme/auth', version: '0.0.0', main: 'src/index.ts', types: 'dist/index.d.ts', peerDependencies: { '@nestjs/common': '*' } }],
  ]) {
    fs.writeFileSync(path.join(auth, 'package.json'), JSON.stringify(manifest));
    if (manifest.types) {
      fs.mkdirSync(path.join(auth, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(auth, 'dist/index.d.ts'), "export * from './auth.module';\n");
      fs.writeFileSync(path.join(auth, 'dist/auth.module.d.ts'), "import { DynamicModule } from '@nestjs/common';\n" +
        'export declare class AuthModule {\n  static forRoot(): DynamicModule;\n}\n');
    }
    const output = query(target);
    // Analyzed as project source, forRoot()'s APP_GUARD provider is a global guard (or the import stays partial).
    if (!/^# partial: module (?:import|metadata) unresolved \(main\.ts:\d+\)$/m.test(output)) {
      assert.match(output, /^\d+ workspace\/auth\/src\/auth\.module\.ts:\d+ guard AuthGuard \[module; APP_GUARD; /m, label);
    }
  }
});

test('Nest local modules behind a tsconfig baseUrl alias are not judged as the same-named package', t => {
  // Review round 5: with baseUrl ".", 'config/app-config.module' is the local file whose forRoot()
  // registers APP_GUARD, while an unrelated inert npm package `config` is installed.
  const { cwd, edit, query } = packagesProject(t);
  const target = 'GET /items/read';
  fs.writeFileSync(path.join(cwd, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { experimentalDecorators: true, baseUrl: '.' }, include: ['*.ts'] }));
  fs.mkdirSync(path.join(cwd, 'config'));
  fs.writeFileSync(path.join(cwd, 'config/app-config.module.ts'), "import { DynamicModule, Module } from '@nestjs/common';\n" +
    "import { APP_GUARD } from '@nestjs/core';\nclass ConfigGuard { canActivate() { return true; } }\n" +
    '@Module({})\nexport class AppConfigModule {\n  static forRoot(): DynamicModule {\n' +
    '    return { module: AppConfigModule, providers: [{ provide: APP_GUARD, useClass: ConfigGuard }] };\n  }\n}\n');
  fs.mkdirSync(path.join(cwd, 'node_modules/config'));
  fs.writeFileSync(path.join(cwd, 'node_modules/config/package.json'), JSON.stringify({ name: 'config', version: '1.0.0', main: 'index.js' }));
  fs.writeFileSync(path.join(cwd, 'node_modules/config/index.js'), 'exports.get = key => process.env[key];\n');
  const original = fs.readFileSync(path.join(cwd, 'main.ts'), 'utf8');
  edit('main.ts', () => "import { AppConfigModule } from 'config/app-config.module';\n" +
    original.replace(/imports: \[InertModule, [^\n]*\] \}\)\nclass Inert/,
      'imports: [InertModule, InertModule.register({}), Feature, TypedModule, AppConfigModule.forRoot()] })\nclass Inert'));
  const output = query(target);
  assert.match(output, /^1 config\/app-config\.module\.ts:7 guard ConfigGuard \[module; APP_GUARD; def config\/app-config\.module\.ts:3\]$/m);
});

test('Nest package verdicts are cached per scanned file and independent of order', t => {
  const { outputFiles } = require('esbuild').buildSync({
    entryPoints: [path.join(__dirname, '../src/core/frameworks/backend/nest/NestPackages.ts')],
    bundle: true, packages: 'external', platform: 'node', write: false
  });
  const load = () => {
    const module = { exports: {} };
    new Function('module', 'require', outputFiles[0].text)(module, require);
    return module.exports;
  };
  const { cwd } = packagesProject(t);
  const modules = path.join(cwd, 'node_modules');
  for (const order of [['cyc-a', 'cyc-b'], ['cyc-b', 'cyc-a']]) {
    const { inertPackage } = load();
    for (const name of order) assert.equal(inertPackage(cwd, name), false, `${order} ${name}`);
  }
  const { inertPackage } = load();
  const inputs = new Set();
  assert.equal(inertPackage(cwd, 'typed-mod', inputs), true);
  assert.ok(inputs.has(path.join(modules, 'typed-mod/index.js')));
  // Same process, same package.json: the cached verdict is re-validated against the scanned files.
  fs.appendFileSync(path.join(modules, 'typed-mod/index.js'), '\nexports.hook = "APP_INTERCEPTOR";\n');
  assert.equal(inertPackage(cwd, 'typed-mod'), false);
  assert.equal(inertPackage(cwd, 'inert-mod'), true);
  assert.equal(inertPackage(cwd, 'exports-mod'), false);
  const guardText = 'import { APP_GUARD } from "@nestjs/core";\nexport const providers = [{ provide: APP_GUARD, useValue: {} }];\n';
  // Loads that cannot be followed are unknown; literal-only code strings, prose and a `types`
  // export condition (never loaded by Node) are not.
  const verdict = (name, files, extra = {}) => {
    const directory = path.join(modules, name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...extra }));
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
      fs.writeFileSync(path.join(directory, file), text);
    }
    return load().inertPackage(cwd, name);
  };
  for (const [name, text] of [
    ['eval-expr', 'const code = "requ" + "ire"; module.exports = eval(code)("./x.js");'],
    ['function-expr', 'module.exports = new Function("r", "return r(" + JSON.stringify("./x.js") + ")")(require);'],
    ['function-alias', 'const F = Function; module.exports = F("return 1")();'],
    ['module-computed', 'module.exports = module["req" + "uire"]("./x.js");'],
    ['import-expr', 'module.exports = import("./x" + ".js");'],
  ]) assert.equal(verdict(name, { 'index.js': text, 'x.js': 'exports.x = 1;' }), false, name);
  assert.equal(verdict('literal-code', { 'index.js':
    '// Routes that require authentication, or `require`-ing this file.\nconst root = Function("return this")();\nexports.root = root;' }), true);
  assert.equal(verdict('typed-exports', { 'index.js': 'exports.x = 1;', 'index.d.ts': 'export declare const x: number;' },
    { exports: { '.': { types: './index.d.ts', require: './index.js' } } }), true);
  // Review round 4: a TypeScript entry (even without a hook) and a relative file nothing answers.
  assert.equal(verdict('r4-ts-main', { 'src/index.ts': 'export const x = 1;\n' }, { main: './src/index.ts' }), false);
  assert.equal(verdict('r4-ts-hook', { 'index.js': 'exports.x = 1;', 'src/guard.ts': guardText }), false);
  assert.equal(verdict('r4-unresolved', { 'index.js': 'exports.x = require("./auth.module");' }), false);

  // Review round 3: each of these loaded an APP_GUARD provider in Node while the CLI said complete.
  const guard = 'const { APP_GUARD } = require("@nestjs/core");\n' +
    'require("@nestjs/common").Module({ providers: [{ provide: APP_GUARD, useValue: {} }] })(class Hooked {});\nexports.x = 1;\n';
  const files = (name, entries) => {
    for (const [file, text] of Object.entries(entries)) {
      fs.mkdirSync(path.dirname(path.join(modules, name, file)), { recursive: true });
      fs.writeFileSync(path.join(modules, name, file), text);
    }
  };
  // A hooked package outside the one imported, reached only through the loads below.
  files('round3-hooked', { 'package.json': '{"name":"round3-hooked","version":"1.0.0"}', 'index.js': guard });
  for (const [name, text, extra] of [
    // eval("require") is the bundler-proof require idiom; plain or aliased.
    ['r3-eval', 'module.exports = eval("require")("round3-hooked");'],
    ['r3-eval-alias', 'const nodeRequire = eval(\'require\');\nmodule.exports = nodeRequire("round3-hooked");'],
    // arguments[1] at the top level of a CommonJS module is require.
    ['r3-arguments', 'module.exports = arguments[1](process.env.TARGET || "./x.js");'],
    ['r3-arguments-arrow', 'const load = () => arguments[1];\nmodule.exports = load()(process.env.TARGET);'],
  ]) assert.equal(verdict(name, { 'index.js': text, 'x.js': 'exports.x = 1;' }, extra), false, name);
  // A comment between import and the specifier.
  assert.equal(verdict('r3-import-comment', { 'index.mjs': 'import /* side effect */ "round3-hooked";\nexport const x = 1;\n' },
    { exports: './index.mjs' }), false);
  assert.equal(verdict('r3-import-comment-local', { 'index.mjs': 'import /* side effect */ "./hook.mjs";\nexport const x = 1;\n',
    'hook.mjs': guard.replace(/require\("@nestjs\/core"\)/, 'globalThis.core') }, { exports: './index.mjs' }), false);
  // Overlapping export wildcards: Node picks the longer prefix ./feature/*.
  files('r3-wildcard', { 'inert/feature/guard.js': 'exports.x = 1;', 'special/guard.js': guard });
  assert.equal(verdict('r3-wildcard', { 'index.js': 'exports.x = 1;' },
    { exports: { '.': './index.js', './*': './inert/*.js', './feature/*': './special/*.js' } }), false);
  // A nearer node_modules copy without package.json shadows the hoisted, inert plain-lib.
  files('r3-nearer', { 'node_modules/plain-lib/index.js': guard });
  assert.equal(verdict('r3-nearer', { 'index.js': 'module.exports = require("plain-lib");' }), false);
  // A hooked file under any name, even one nothing reachable loads, makes the package not inert.
  assert.equal(verdict('r3-unreached', { 'index.js': 'exports.x = 1;', 'lib/unused.js': guard }), false);
  // A loader builtin, the loader's extension table and module.paths.
  for (const [name, text] of [
    ['r3-vm', 'const vm = require("vm");\nexports.x = 1;'],
    ['r3-extensions', 'require.extensions[".txt"] = require.extensions[".js"];\nexports.x = 1;'],
    ['r3-paths', 'module.paths.unshift("/elsewhere");\nexports.x = require("plain-lib");'],
  ]) assert.equal(verdict(name, { 'index.js': text }), false, name);
  // Controls: these stay inert. arguments inside a function is that function's own; the word
  // "module" as data; a declared dependency and a literal require of an inert package.
  assert.equal(verdict('r3-inert', {
    'index.js': 'function first() { return arguments[0]; }\nconst config = { sourceType: "module" };\n' +
      'exports.plain = require("plain-lib");\nexports.first = first;\nexports.config = config;\n',
  }, { dependencies: { 'plain-lib': '1.0.0', 'not-installed': '1.0.0' } }), true);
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
  // The router prefix is a settings default: assumed, so the answer is partial.
  assert.match(read, /^# partial: settings default assumed \(service\/main\.py:8\)$/m);
  notComplete(read);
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
  // The unresolved mount answers only requests under its own path.
  assert.doesNotMatch(conditional, /mounted sub-application not indexed/);
  assert.match(query('GET /static/app.js'), /^# partial: mounted sub-application not indexed \(service\/main.py:\d+\)$/m);
  assert.match(conditional, /# partial: unrecognized app call app\.foo/);
  assert.match(conditional, /# partial: conditional registration/);
  assert.match(conditional, /# partial: prefix unresolved/);
  assert.match(conditional, /^handler .* dynamic \[cond\]$/m);
  assert.doesNotMatch(conditional, /# complete/);
});

function monorepoProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-fastapi-monorepo-'));
  const repo = path.join(root, 'repo');
  fs.cpSync(path.join(__dirname, 'fixtures/fastapi-monorepo'), repo, { recursive: true });
  fs.mkdirSync(path.join(repo, '.git'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(repo, 'backend');
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
  const query = target => execFileSync(process.execPath, [cli, 'query', 'wrappers', target], { cwd, env, encoding: 'utf8' })
    .replace(/^Project: .*\n/m, '').replace(/\(index \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z, /, '(index <timestamp>, ');
  return { root, repo, query };
}

test('FastAPI reads the version from an ancestor lockfile up to the git root', t => {
  const { root, repo, query } = monorepoProject(t);
  // Above the git root: never read.
  fs.writeFileSync(path.join(root, 'uv.lock'), '[[package]]\nname = "fastapi"\nversion = "0.141.1"\n');
  golden('fastapi-monorepo', query('GET /api/me'));
  const lock = path.join(repo, 'uv.lock');
  const original = fs.readFileSync(lock, 'utf8');
  fs.writeFileSync(lock, original.replace('version = "0.79.1"', 'version = "0.100.0"'));
  assert.match(query('GET /api/me'), /^# partial: semantics not verified for fastapi 0\.100\.0 \(app\/main\.py:\d+\)$/m);
  fs.unlinkSync(lock);
  const range = query('GET /api/me');
  assert.match(range, /^# framework: fastapi >=0\.79,<1\.0 \(manifest-range\)$/m);
  assert.doesNotMatch(range, /0\.141\.1/);
  fs.writeFileSync(path.join(repo, 'backend/uv.lock'), '[[package]]\nname = "fastapi"\nversion = "0.79.1"\n');
  assert.match(query('GET /api/me'), /^# framework: fastapi 0\.79\.1 \(lockfile\)$/m);
});

test('FastAPI ignores an ancestor lock pin outside the project manifest constraint', t => {
  const { repo, query } = monorepoProject(t);
  const manifest = path.join(repo, 'backend/pyproject.toml');
  const original = fs.readFileSync(manifest, 'utf8');
  // Manifest upgraded without refreshing the workspace lock (still 0.79.1): the lock is stale.
  fs.writeFileSync(manifest, original.replace('fastapi>=0.79,<1.0', 'fastapi[standard] >= 0.115, < 0.116'));
  const stale = query('GET /api/me');
  assert.doesNotMatch(stale, /fastapi 0\.79\.1/);
  assert.doesNotMatch(stale, /^# complete:/m);
  // Poetry syntax the pin satisfies keeps the lock version; one it does not, drops it.
  fs.writeFileSync(manifest, original.replace('dependencies = ["fastapi>=0.79,<1.0"]',
    'dependencies = []\n\n[tool.poetry.dependencies]\nfastapi = { version = "^0.79", extras = ["all"] }'));
  assert.match(query('GET /api/me'), /^# framework: fastapi 0\.79\.1 \(ancestor lockfile\)$/m);
  fs.writeFileSync(manifest, original.replace('dependencies = ["fastapi>=0.79,<1.0"]',
    'dependencies = []\n\n[tool.poetry.dependencies]\nfastapi = "~0.80"'));
  assert.doesNotMatch(query('GET /api/me'), /fastapi 0\.79\.1|^# complete:/m);
  // Only fastapi itself constrains: a fastapi-* package's range is not read as fastapi's.
  fs.writeFileSync(path.join(repo, 'backend/requirements.txt'), 'fastapi-users>=13\nfastapi\n');
  fs.writeFileSync(manifest, original);
  assert.match(query('GET /api/me'), /^# framework: fastapi 0\.79\.1 \(ancestor lockfile\)$/m);
});

test('FastAPI marks a decorated dependency factory partial', t => {
  const { repo, query } = monorepoProject(t);
  // lru_cache returns the same callable for both calls: FastAPI runs it once, not twice.
  fs.writeFileSync(path.join(repo, 'backend/app/main.py'), `from functools import lru_cache
from fastapi import APIRouter, Depends, FastAPI

@lru_cache(maxsize=None)
def require_role(role):
    def check_role():
        return role
    return check_role

def plain_role(role):
    def check_plain():
        return role
    return check_plain

router = APIRouter(prefix="/api", dependencies=[Depends(require_role("reader"))])

@router.get("/me")
def me(role: str = Depends(require_role("reader"))):
    return {"role": role}

app = FastAPI()
app.include_router(router)

@app.get("/plain")
def plain(role: str = Depends(plain_role("reader"))):
    return {"role": role}
`);
  // A project-root lock keeps the verified profile, so /plain can be complete.
  fs.copyFileSync(path.join(repo, 'uv.lock'), path.join(repo, 'backend/uv.lock'));
  const cached = query('GET /api/me');
  assert.match(cached, /^# partial: .*decorated dependency factory identity unresolved/m);
  assert.doesNotMatch(cached, /^# complete:/m);
  assert.match(query('GET /plain'), /^# complete:/m);
});

test('FastAPI follows signature-preserving endpoint decorator wrappers', t => {
  const { repo, query } = monorepoProject(t);
  fs.writeFileSync(path.join(repo, 'backend/app/main.py'), `import functools
import inspect
from functools import wraps
from fastapi import APIRouter, Depends, FastAPI
from elsewhere import mystery

def get_db():
    return 1

def get_user(db=Depends(get_db)):
    return 2

def audit(tag):
    def deco(fn):
        @functools.wraps(fn)
        async def audited(*args, **kwargs):
            return await fn(*args, **kwargs)
        return audited
    return deco

def timed(fn: object):
    @wraps(fn)
    async def timer(*args, **kwargs):
        return await fn(*args, **kwargs)
    return timer

def signed(fn):
    async def copy(*args, **kwargs):
        return await fn(*args, **kwargs)
    copy.__signature__ = inspect.signature(fn)
    return copy

def bare(fn):
    async def replaced(token: str):
        return await fn()
    return replaced

def maybe(flag):
    def deco(fn):
        @functools.wraps(fn)
        async def kept(*args, **kwargs):
            return await fn(*args, **kwargs)
        return kept
    if flag:
        return bare
    return deco

router = APIRouter(prefix="/api")

@router.get("/maybe")
@maybe(True)
async def maybe_route(user=Depends(get_user)):
    return user

@router.post("/below")
@audit("x")
@timed
async def below(user=Depends(get_user)):
    return user

@audit("y")
@router.get("/above")
async def above(user=Depends(get_user)):
    return user

@router.get("/signed")
@signed
async def copied(user=Depends(get_user)):
    return user

@router.get("/bare")
@bare
async def plain(user=Depends(get_user)):
    return user

@router.get("/unknown")
@mystery("z")
async def unknown(user=Depends(get_user)):
    return user

app = FastAPI()
app.include_router(router)
`);
  fs.copyFileSync(path.join(repo, 'uv.lock'), path.join(repo, 'backend/uv.lock'));
  const below = query('POST /api/below');
  assert.match(below, /^# complete:/m);
  assert.match(below, /^1 app\/main\.py:\d+ dependency get_db .*\n2 app\/main\.py:\d+ dependency get_user .*\n3 app\/main\.py:56 route-middleware decorator wrapper audited \[route; @audit\("x"\); def app\/main\.py:16\]\n4 app\/main\.py:57 route-middleware decorator wrapper timer .*\nhandler app\/main\.py:58 below$/m);
  // Above the route decorator: the route already holds the undecorated function.
  const above = query('GET /api/above');
  assert.match(above, /^# complete:/m);
  assert.doesNotMatch(above, /decorator wrapper/);
  assert.match(query('GET /api/signed'), /^3 app\/main\.py:\d+ route-middleware decorator wrapper copy .*\nhandler app\/main\.py:\d+ copied$/m);
  const bare = query('GET /api/bare');
  assert.match(bare, /^# partial: endpoint decorator bare does not preserve the endpoint signature/m);
  assert.doesNotMatch(bare, /^# complete:|dependency get_user/m);
  const maybe = query('GET /api/maybe');
  assert.match(maybe, /^# partial: endpoint decorator maybe not resolved/m);
  assert.doesNotMatch(maybe, /^# complete:|decorator wrapper/m);
  const unknown = query('GET /api/unknown');
  assert.match(unknown, /^# partial: endpoint decorator mystery not resolved/m);
  assert.doesNotMatch(unknown, /^# complete:/m);
});

test('FastAPI lists Annotated dependencies under an endpoint decorator wrapper in parameter order', t => {
  const { repo, query } = monorepoProject(t);
  fs.writeFileSync(path.join(repo, 'backend/app/main.py'), `import functools
from typing import Annotated, Optional
from fastapi import APIRouter, Depends, FastAPI, Security

def get_db():
    return 1

def get_user(db: Annotated[int, Depends(get_db)]):
    return 2

def get_scopes():
    return 3

def get_extra():
    return 4

CurrentUser = Annotated[str, Depends(get_user)]
Admin = Annotated[CurrentUser, "admin"]

def audit(tag):
    def deco(fn):
        @functools.wraps(fn)
        async def audited(*args, **kwargs):
            return await fn(*args, **kwargs)
        return audited
    return deco

router = APIRouter(prefix="/api")

@router.get("/me", dependencies=[Depends(get_extra)])
@audit("x")
async def me(user: Admin, scopes: Annotated[int, Security(get_scopes, scopes=["me"])], other: Optional[CurrentUser] = None):
    return user

app = FastAPI()
app.include_router(router)
`);
  fs.writeFileSync(path.join(repo, 'backend/uv.lock'), '[[package]]\nname = "fastapi"\nversion = "0.115.0"\n');
  const output = query('GET /api/me');
  assert.match(output, /^1 app\/main\.py:\d+ dependency get_extra .*\n2 app\/main\.py:\d+ dependency get_db \[param; via me\.user > get_user\.db;.*\n3 app\/main\.py:\d+ dependency get_user \[param; via me\.user;.*\n4 app\/main\.py:\d+ dependency get_scopes \[param; via me\.scopes; scopes \["me"\];.*\n5 app\/main\.py:\d+ route-middleware decorator wrapper audited .*\nhandler app\/main\.py:\d+ me$/m);
  assert.doesNotMatch(output, /^# complete:|me\.other/m);
});

test('FastAPI chains below the row cap list every layer; over the row limit they fold dependency parameters first', t => {
  // App-wide middleware, a route dependency whose own parameters are six security schemes, a decorated endpoint.
  const { run, query } = wasmProject(t, 'fastapi-many-layers');
  const output = query('GET /v1/models');
  const rows = output.split('\n');
  assert.match(output, /^# wrappers GET \/v1\/models : 28 layers, 23 files \(/m, output);
  assert.match(output, /^# route: service\/gateway_proxy\/proxy_server\.py:\d+ GET \/v1\/models$/m, output);
  assert.match(output, /^# framework: fastapi /m, output);
  assert.deepEqual(rows.filter(line => /^\d+ /.test(line)).map(line => Number(line.split(' ')[0])),
    Array.from({ length: 28 }, (_, index) => index + 1), output);
  assert.deepEqual(rows.filter(line => / dependency APIKeyHeader\(/.test(line)).map(line => Number(line.split(' ')[0])),
    [21, 22, 23, 24, 25, 26], output);
  assert.match(output, /^20 \S+ middleware RequestIdentifierPropagationMiddleware .*\n(?:.*\n){6}27 \S+ dependency user_api_key_auth \[route; .*\n28 \S+ route-middleware decorator wrapper wrapper .*\nhandler service\/gateway_proxy\/proxy_server\.py:\d+ model_list\n# (?:complete|partial): /m, output);
  assert.doesNotMatch(output, /showing|^# elided|^# more|^\d+-\d+ /m, output);
  // Still over the row limit after folding: middle rows are elided, the tail and the handler stay.
  const limited = run('query', 'wrappers', 'GET /v1/models', '--limit', '12');
  assert.match(limited, /^# wrappers GET \/v1\/models : 28 layers, 23 files, showing 10 of 28 layers /m, limited);
  assert.match(limited, /^# route: /m, limited);
  assert.deepEqual(limited.split('\n').filter(line => /^\d|^# elided|^handler /.test(line)).map(line => line.split(' ')[0] === '#' ? line : line.split(' ')[0]),
    ['1', '2', '3', '# elided: 12 rows between #3 and #16', '16', '17', '18', '19', '20', '21-26', '27', '28', 'handler'], limited);
  assert.match(limited, /^# more: 18 \(try .* --limit 29 /m, limited);
});

test('FastAPI follows endpoint decorators that hand the endpoint to a helper building the wrapper', t => {
  const { repo, query } = monorepoProject(t);
  const app = path.join(repo, 'backend/app');
  fs.mkdirSync(path.join(app, 'helpers'));
  fs.writeFileSync(path.join(app, '__init__.py'), '');
  fs.writeFileSync(path.join(app, 'helpers/__init__.py'), '');
  fs.writeFileSync(path.join(app, 'helpers/utils.py'), `from functools import wraps
from .impl import build as make_wrapper

def span_wrapper(func):
    return _wrap(func, log_payload=False)

def _wrap(endpoint, *, log_payload):
    @wraps(endpoint)
    async def wrapper(*args, **kwargs):
        return await endpoint(*args, **kwargs)
    return wrapper

def plain_span(func):
    """Forwards positionally."""
    return _wrap(func)

def keyword_span(func):
    return _wrap(log_payload=True, endpoint=func)

_alias = _wrap

def aliased_span(func):
    return _alias(func, log_payload=True)

def imported_span(func):
    return make_wrapper("tag", func)

def logged_span(func):
    print("decorating")
    return _wrap(func, log_payload=False)

def other_target(func):
    return _wrap(print, log_payload=False)

def bare_span(func):
    return _bare(func)

def _bare(endpoint):
    async def bare(token: str):
        return await endpoint()
    return bare
`);
  fs.writeFileSync(path.join(app, 'helpers/impl.py'), `import functools

def build(tag, fn):
    @functools.wraps(fn)
    async def traced(*args, **kwargs):
        return await fn(*args, **kwargs)
    return traced
`);
  fs.writeFileSync(path.join(app, 'main.py'), `from typing import Annotated
from fastapi import APIRouter, Depends, FastAPI
from app.helpers import utils
from app.helpers.utils import span_wrapper, plain_span, keyword_span, aliased_span, imported_span, logged_span, other_target, bare_span
from elsewhere import vendor_span

class KeyWriter:
    pass

def auth():
    return 1

def _default_key_writer():
    return KeyWriter()

router = APIRouter(prefix="/api")

@router.get("/v1/things", dependencies=[Depends(auth)])
@router.get("/things", dependencies=[Depends(auth)])
@span_wrapper
async def list_things(limit: int = 10, key_writer: Annotated[KeyWriter | None, Depends(_default_key_writer)] = None):
    return []

@router.get("/plain")
@plain_span
async def plain(user=Depends(auth)):
    return user

@router.get("/keyword")
@keyword_span
async def keyword(user=Depends(auth)):
    return user

@router.get("/aliased")
@aliased_span
async def aliased(user=Depends(auth)):
    return user

@router.get("/imported")
@imported_span
async def imported(user=Depends(auth)):
    return user

@router.get("/module")
@utils.span_wrapper
async def module(user=Depends(auth)):
    return user

@router.get("/logged")
@logged_span
async def logged(user=Depends(auth)):
    return user

@router.get("/other")
@other_target
async def other(user=Depends(auth)):
    return user

@router.get("/bare")
@bare_span
async def bare(user=Depends(auth)):
    return user

@router.get("/vendor")
@vendor_span
async def vendor(user=Depends(auth)):
    return user

app = FastAPI()
app.include_router(router)
`);
  fs.writeFileSync(path.join(repo, 'backend/uv.lock'), '[[package]]\nname = "fastapi"\nversion = "0.115.0"\n');
  // Each stacked route decorator registers the decorated function: both routes get the wrapper layer.
  for (const [target, line] of [['GET /api/things', 19], ['GET /api/v1/things', 18]]) {
    const output = query(target);
    assert.doesNotMatch(output, /endpoint decorator/, output);
    assert.match(output, new RegExp(`^1 app/main\\.py:${line} dependency auth \\[route; via route dependencies; def app/main\\.py:10\\]\\n` +
      '2 app/main\\.py:21 dependency _default_key_writer \\[param; via list_things\\.key_writer; def app/main\\.py:13\\]\\n' +
      '3 app/main\\.py:20 route-middleware decorator wrapper _wrap\\.wrapper \\[route; @span_wrapper; def app/helpers/utils\\.py:9\\]\\n' +
      'handler app/main\\.py:21 list_things$', 'm'), output);
  }
  for (const [route, label, def] of [['plain', '_wrap.wrapper', 'utils.py:9'], ['keyword', '_wrap.wrapper', 'utils.py:9'],
    ['aliased', '_wrap.wrapper', 'utils.py:9'], ['imported', 'build.traced', 'impl.py:5'], ['module', '_wrap.wrapper', 'utils.py:9']]) {
    const output = query(`GET /api/${route}`);
    assert.doesNotMatch(output, /endpoint decorator/, output);
    assert.match(output, new RegExp(`^1 app/main\\.py:\\d+ dependency auth \\[param; via ${route}\\.user;.*\\n` +
      `2 app/main\\.py:\\d+ route-middleware decorator wrapper ${label.replace('.', '\\.')} .*def app/helpers/${def.replace('.', '\\.')}\\]\\n` +
      `handler app/main\\.py:\\d+ ${route}$`, 'm'), output);
  }
  // Not followed: a forwarder doing more than the return, a helper given something else, a wrapper that replaces the
  // signature and an unresolved decorator. Each stays partial and the handler's dependencies are not claimed.
  for (const [route, reason] of [['logged', 'logged_span may change the endpoint signature'], ['other', 'other_target not resolved'],
    ['bare', 'bare_span does not preserve the endpoint signature'], ['vendor', 'vendor_span not resolved']]) {
    const output = query(`GET /api/${route}`);
    assert.match(output, new RegExp(`^# partial: endpoint decorator ${reason} \\(app/main\\.py:\\d+\\)$`, 'm'), output);
    assert.doesNotMatch(output, /^# complete:|decorator wrapper|dependency auth/m, output);
  }
});

test('FastAPI lists Annotated dependencies with optional and union types and defaults in parameter order', t => {
  const { repo, query } = monorepoProject(t);
  const app = path.join(repo, 'backend/app');
  fs.writeFileSync(path.join(app, 'utils.py'), `from functools import wraps

def span_wrapper(func):
    return _wrap(func, log_payload=False)

def _wrap(endpoint, *, log_payload):
    @wraps(endpoint)
    async def wrapper(*args, **kwargs):
        return await endpoint(*args, **kwargs)
    return wrapper
`);
  fs.writeFileSync(path.join(app, 'main.py'), `import typing
import typing_extensions
from typing import Annotated, Optional, Union
from fastapi import APIRouter, Depends, FastAPI
from .utils import span_wrapper

class KeyWriter:
    pass

def auth():
    return 1

def dep_pipe():
    return KeyWriter()

def dep_optional():
    return KeyWriter()

def dep_union():
    return KeyWriter()

def dep_string():
    return KeyWriter()

def dep_typing():
    return KeyWriter()

def dep_extensions():
    return KeyWriter()

def dep_extra():
    return KeyWriter()

router = APIRouter(prefix="/api")

@router.get("/writers", dependencies=[Depends(auth)])
@span_wrapper
async def writers(
    a: Annotated[KeyWriter | None, Depends(dep_pipe)] = None,
    b: Annotated[Optional[KeyWriter], Depends(dep_optional)] = None,
    limit: int = 10,
    c: Annotated[Union[KeyWriter, None], Depends(dep_union)] = None,
    d: Annotated["KeyWriter | None", Depends(dep_string)] = None,
    *,
    e: typing.Annotated[KeyWriter | None, Depends(dep_typing)] = None,
    f: typing_extensions.Annotated[Optional[KeyWriter], Depends(dep_extensions)] = None,
    g: Annotated[KeyWriter | None, "doc", Depends(dep_extra), "more"] = None,
):
    return []

@router.get("/plain")
async def plain(key_writer: Annotated[KeyWriter | None, Depends(dep_pipe)] = None):
    return key_writer

app = FastAPI()
app.include_router(router)
`);
  fs.writeFileSync(path.join(repo, 'backend/uv.lock'), '[[package]]\nname = "fastapi"\nversion = "0.115.0"\n');
  const output = query('GET /api/writers');
  assert.doesNotMatch(output, /unresolved|endpoint decorator/, output);
  assert.match(output, /^1 app\/main\.py:\d+ dependency auth \[route; .*\n2 app\/main\.py:39 dependency dep_pipe \[param; via writers\.a; def app\/main\.py:13\]\n3 app\/main\.py:40 dependency dep_optional \[param; via writers\.b;.*\n4 app\/main\.py:42 dependency dep_union \[param; via writers\.c;.*\n5 app\/main\.py:43 dependency dep_string \[param; via writers\.d;.*\n6 app\/main\.py:45 dependency dep_typing \[param; via writers\.e;.*\n7 app\/main\.py:46 dependency dep_extensions \[param; via writers\.f;.*\n8 app\/main\.py:47 dependency dep_extra \[param; via writers\.g;.*\n9 app\/main\.py:37 route-middleware decorator wrapper _wrap\.wrapper \[route; @span_wrapper; def app\/utils\.py:8\]\nhandler app\/main\.py:38 writers$/m);
  assert.match(query('GET /api/plain'), /^1 app\/main\.py:52 dependency dep_pipe \[param; via plain\.key_writer; def app\/main\.py:13\]\nhandler app\/main\.py:52 plain$/m);
});

test('FastAPI analyses endpoint decorator modules ahead of the Python source limit', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-fastapi-decorator-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'repo');
  const fillers = Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(2, '0')}`);
  const files = {
    'pyproject.toml': '[project]\nname = "decorator-budget"\nversion = "0.1.0"\ndependencies = ["fastapi==0.115.0"]\n',
    'app/__init__.py': '',
    ...Object.fromEntries(fillers.map(name => [`app/${name}.py`, `VALUE = "${name}"\n`])),
    'app/helpers/__init__.py': '',
    'app/helpers/utils.py': 'from app.helpers.impl import _wrap\n\n\ndef span_wrapper(func):\n    return _wrap(func, log_payload=False)\n',
    'app/helpers/impl.py': 'from functools import wraps\n\n\ndef _wrap(endpoint, *, log_payload):\n    @wraps(endpoint)\n' +
      '    async def wrapper(*args, **kwargs):\n        return await endpoint(*args, **kwargs)\n    return wrapper\n',
    // The helper module is imported after many others: breadth-first it would fall outside the budget.
    'app/routes.py': `from fastapi import APIRouter, Depends\nfrom app import ${fillers.join(', ')}\nfrom app.helpers.utils import span_wrapper\n\n` +
      'router = APIRouter()\n\n\ndef auth():\n    return 1\n\n\n@router.get("/v1/things", dependencies=[Depends(auth)])\n' +
      '@router.get("/things", dependencies=[Depends(auth)])\n@span_wrapper\nasync def list_things():\n    return []\n',
    'app/main.py': 'from fastapi import FastAPI\nfrom app.routes import router\n\napp = FastAPI()\napp.include_router(router)\n'
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(cwd, rel), content);
  }
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
  for (const budget of ['8', '3']) {
    const run = target => execFileSync(process.execPath, [cli, 'query', 'wrappers', target], {
      cwd, env: { ...env, NEORION_PYTHON_FILE_BUDGET: budget }, encoding: 'utf8' });
    for (const target of ['GET /things', 'GET /v1/things']) {
      const output = run(target);
      assert.match(output, /^# partial: Python source analysis limit reached \(app\/f\d\d\.py:1\)$/m, `${budget} ${output}`);
      assert.doesNotMatch(output, /endpoint decorator/, `${budget} ${output}`);
      assert.match(output, /^1 app\/routes\.py:\d+ dependency auth .*\n2 app\/routes\.py:14 route-middleware decorator wrapper _wrap\.wrapper \[route; @span_wrapper; def app\/helpers\/impl\.py:6\]\nhandler app\/routes\.py:15 list_things$/m, `${budget} ${output}`);
    }
  }
});

test('FastAPI version from an ancestor workspace lock is shown but not verified', t => {
  // Final review repro: uv workspace member with fastapi>=0.79,<0.80 locked at 0.79.1 in the
  // workspace uv.lock. Starlette 0.19.1 matches lowercase UUIDs only, so an uppercase UUID runs
  // the slug route at runtime; the ancestor-lock version must not claim a verified profile.
  const { repo, query } = monorepoProject(t);
  const manifest = path.join(repo, 'backend/pyproject.toml');
  fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').replace('fastapi>=0.79,<1.0', 'fastapi>=0.79,<0.80'));
  const lock = path.join(repo, 'uv.lock');
  fs.writeFileSync(lock, fs.readFileSync(lock, 'utf8').replace('>=0.79,<1.0', '>=0.79,<0.80'));
  fs.writeFileSync(path.join(repo, 'backend/app/main.py'), `from fastapi import Depends, FastAPI

def check_id_access():
    return "id"

def check_slug_access():
    return "slug"

app = FastAPI()

@app.get("/items/{item_id:uuid}", dependencies=[Depends(check_id_access)])
def by_id(item_id):
    return {"handler": "id"}

@app.get("/items/{slug}", dependencies=[Depends(check_slug_access)])
def by_slug(slug: str):
    return {"handler": "slug"}
`);
  const output = query('GET /items/550E8400-E29B-41D4-A716-446655440000');
  assert.match(output, /^# framework: fastapi 0\.79\.1 \(ancestor lockfile\)$/m);
  assert.match(output, /^# partial: semantics not verified for fastapi 0\.79\.1 \(app\/main\.py:\d+\)$/m);
  assert.doesNotMatch(output, /^# complete:/m);
});

test('FastAPI non-canonical UUID segments are partial because Starlette versions match them differently', t => {
  // Starlette 0.41.3 and earlier match only lowercase hyphenated UUIDs; 0.46.2 and later also
  // match uppercase hex and missing hyphens. Either form can pick a different route by version.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-uuid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'pyproject.toml'), '[project]\nname = "b"\nversion = "0"\ndependencies = ["fastapi>=0.79,<0.80"]\n');
  fs.writeFileSync(path.join(dir, 'uv.lock'), 'version = 1\n\n[[package]]\nname = "fastapi"\nversion = "0.79.1"\n');
  fs.writeFileSync(path.join(dir, 'main.py'), `from fastapi import Depends, FastAPI

def check_id_access():
    return "id"

app = FastAPI()

@app.get("/items/{item_id:uuid}", dependencies=[Depends(check_id_access)])
def by_id(item_id):
    return {"handler": "id"}

@app.get("/items/{slug}")
def by_slug(slug: str):
    return {"handler": "slug"}
`);
  const run = target => execFileSync(process.execPath, [cli, 'query', 'wrappers', target, '--root', dir], { encoding: 'utf8', env: { ...process.env, XDG_CACHE_HOME: path.join(dir, '.cache-x') } });
  for (const id of ['550E8400-E29B-41D4-A716-446655440000', '550e8400e29b41d4a716446655440000']) {
    const output = run(`GET /items/${id}`);
    assert.match(output, /^# partial: uuid path parameter matching depends on the Starlette version$/m);
    assert.doesNotMatch(output, /^# complete:/m);
  }
  assert.match(run('GET /items/550e8400-e29b-41d4-a716-446655440000'), /^# complete:/m);
  assert.match(run('GET /items/abc'), /^# complete:/m);
});

test('FastAPI ignores ancestor lockfiles that do not belong to the project', t => {
  const rangeOnly = output => {
    assert.match(output, /^# framework: fastapi >=0\.79,<1\.0 \(manifest-range\)$/m);
    assert.doesNotMatch(output, /^# complete:/m);
  };
  {
    // No .git marker: no ancestor lookup at all, even with a decoy lock one level up.
    const { root, repo, query } = monorepoProject(t);
    fs.rmSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, 'uv.lock'), fs.readFileSync(path.join(repo, 'uv.lock'), 'utf8')
      .replace('editable = "backend"', 'editable = "repo/backend"'));
    rangeOnly(query('GET /api/me'));
  }
  {
    // An exact pin at the root wins over the ancestor lock.
    const { repo, query } = monorepoProject(t);
    fs.writeFileSync(path.join(repo, 'backend/requirements.txt'), 'fastapi==0.115.14\n');
    rangeOnly(query('GET /api/me'));
    fs.rmSync(path.join(repo, 'backend/pyproject.toml'));
    const output = query('GET /api/me');
    assert.match(output, /^# framework: fastapi 0\.115\.14 \(manifest-range\)$/m);
    assert.doesNotMatch(output, /^# complete:/m);
  }
  {
    // The ancestor lock does not list this directory as a workspace member or path source.
    const { repo, query } = monorepoProject(t);
    const lock = path.join(repo, 'uv.lock');
    fs.writeFileSync(lock, fs.readFileSync(lock, 'utf8').replace('editable = "backend"', 'editable = "other"'));
    rangeOnly(query('GET /api/me'));
  }
  {
    // A symlinked ancestor lockfile pointing outside the checkout is not read.
    const { root, repo, query } = monorepoProject(t);
    const lock = path.join(repo, 'uv.lock');
    fs.renameSync(lock, path.join(root, 'outside.lock'));
    fs.symlinkSync(path.join(root, 'outside.lock'), lock);
    rangeOnly(query('GET /api/me'));
  }
  {
    // A covering lock with two fastapi records (forked resolutions): which one this project
    // runs is not known, so the version is unknown, never the first record.
    const { repo, query } = monorepoProject(t);
    const lock = path.join(repo, 'uv.lock');
    fs.appendFileSync(lock, '\n[[package]]\nname = "fastapi"\nversion = "0.115.14"\nsource = { registry = "https://pypi.org/simple" }\n');
    const output = query('GET /api/me');
    assert.doesNotMatch(output, /fastapi 0\.79\.1|fastapi 0\.115\.14/);
    assert.doesNotMatch(output, /^# complete:/m);
    // The same holds for a lock at the project root.
    fs.renameSync(lock, path.join(repo, 'backend/uv.lock'));
    const local = query('GET /api/me');
    assert.doesNotMatch(local, /fastapi 0\.79\.1|fastapi 0\.115\.14/);
    assert.doesNotMatch(local, /^# complete:/m);
  }
});

test('FastAPI frontend static fallbacks are notes only for versions that have frontend()', t => {
  const { repo, query } = monorepoProject(t);
  const main = path.join(repo, 'backend/app/main.py');
  const lock = path.join(repo, 'uv.lock');
  const pin = version => fs.writeFileSync(lock, fs.readFileSync(lock, 'utf8').replace(/version = "0\.\d+\.\d+"\nsource = \{ registry/,
    `version = "${version}"\nsource = { registry`));
  fs.writeFileSync(main, fs.readFileSync(main, 'utf8').replace('app = FastAPI()', 'router.frontend("/docs-site", directory="site")\n\napp = FastAPI()') +
    'app.frontend("/", directory="dist")\n');
  // fastapi 0.138.0 is the first release with FastAPI.frontend / APIRouter.frontend.
  pin('0.141.1');
  const output = query('GET /api/me');
  assert.match(output, /^# not shown: frontend static fallback \(app\/main\.py:16\)$/m);
  assert.match(output, /^# not shown: frontend static fallback \(app\/main\.py:20\)$/m);
  assert.doesNotMatch(output, /unrecognized app call/);
  assert.match(output, /^# partial: semantics not verified for fastapi 0\.141\.1 \(app\/main\.py:\d+\)$/m);
  pin('0.137.0');
  assert.match(query('GET /api/me'), /^# partial: unrecognized app call app\.frontend \(app\/main\.py:20\)$/m);
  pin('0.79.1');
  const legacy = query('GET /api/me');
  assert.match(legacy, /^# partial: unrecognized app call app\.frontend \(app\/main\.py:20\)$/m);
  assert.doesNotMatch(legacy, /^# complete:/m);
  pin('0.141.1');
  fs.writeFileSync(main, fs.readFileSync(main, 'utf8').replace('app.frontend("/", directory="dist")', 'app.frontier("/", directory="dist")'));
  assert.match(query('GET /api/me'), /^# partial: unrecognized app call app\.frontier \(app\/main\.py:20\)$/m);
});

// Chain rows, handler and trailers without the index header lines.
function chainOf(output) {
  return output.split('\n').filter(line => /^(?:\d+ |handler |# (?:route|complete|partial))/.test(line)).join('\n');
}

test('FastAPI unrolls include_router loops over literal collections in registration order', t => {
  // Checked against fastapi 0.79.1 / starlette 0.19.1 by calling the ASGI app: every path below is answered by the
  // handler shown, with the dependencies in this order, and user_middleware is [TrustedHost, GZip].
  const { run, query } = wasmProject(t, 'fastapi-loops/resolved');
  assert.match(run('graph'), /fastapi router/);
  const middleware = '1 app/main.py:12 middleware TrustedHostMiddleware [app; add_middleware]\n' +
    '2 app/main.py:12 middleware GZipMiddleware [app; add_middleware]\n';
  const complete = '# complete: indexed backend chains';
  // Dict literal via .items(): /api/me is matched by auth before the users `/{user_id}` route included after it.
  assert.equal(chainOf(query('GET /api/me')), '# route: app/routers/auth.py:6 GET /api/me\n' + middleware +
    '3 app/main.py:17 dependency verify_token [router; via router dependencies; def app/deps.py:4]\n' +
    'handler app/routers/auth.py:7 me\n' + complete);
  assert.equal(chainOf(query('GET /api/42')), '# route: app/routers/users.py:8 GET /api/:user_id\n' + middleware +
    '3 app/main.py:17 dependency verify_token [router; via router dependencies; def app/deps.py:4]\n' +
    '4 app/routers/users.py:5 dependency tenant [router; via router dependencies; def app/deps.py:8]\n' +
    'handler app/routers/users.py:9 get_user\n' + complete);
  // List of (prefix, router) tuples.
  assert.equal(chainOf(query('GET /items/')), '# route: app/routers/items.py:6 GET /items/\n' + middleware +
    'handler app/routers/items.py:7 list_items\n' + complete);
  assert.equal(chainOf(query('POST /orders/7')), '# route: app/routers/orders.py:6 POST /orders/:order_id\n' + middleware +
    'handler app/routers/orders.py:7 create_order\n' + complete);
  // A read-only list name, with assert and a body assignment.
  for (const name of ['reports', 'admin']) {
    assert.equal(chainOf(query(`GET /x/${name}`)), `# route: app/routers/${name}.py:6 GET /x/${name}\n` + middleware +
      '3 app/main.py:29 dependency audit [router; via router dependencies; def app/deps.py:12]\n' +
      `handler app/routers/${name}.py:7 ${name}\n` + complete);
  }
  // A helper run once per element.
  assert.equal(chainOf(query('GET /helper/hooks')), '# route: app/routers/hooks.py:6 GET /helper/hooks\n' + middleware +
    'handler app/routers/hooks.py:7 hooks\n' + complete);
  // The catch-all registered after the loops only answers what they do not.
  assert.equal(chainOf(query('GET /nothing/here')), '# route: app/main.py:42 GET /:path\n' + middleware +
    'handler app/main.py:43 catch_all\n# partial: path match uncertain (app/main.py:42)');
});

test('FastAPI keeps loops over mutated collections, branching bodies and unknown elements partial', t => {
  const { cwd, run, query } = wasmProject(t, 'fastapi-loops/partial');
  const partials = ['# partial: included router unresolved (app/main.py:58)',
    '# partial: included router unresolved (app/main.py:62)',
    '# partial: FastAPI loop registration unresolved (app/main.py:56)'];
  // Routes the unrolled loops resolve keep their chain, but no answer is complete.
  const me = query('GET /api/me');
  assert.match(me, /^handler app\/routers\/auth.py:7 me$/m);
  assert.doesNotMatch(me, /^# complete/m);
  for (const line of partials) assert.ok(me.split('\n').includes(line), line);
  // A list appended to in straight-line code before the loop is unrolled with the appended element, in order (the
  // catch-all registered before it still answers its requests first).
  const lateRoutes = () => run('query', 'search', 'late', '--kind', 'route');
  assert.match(lateRoutes(), /^route app\/routers\/items\.py:6 GET \/late\/\nroute app\/routers\/orders\.py:6 POST \/late\/:order_id$/m);
  assert.doesNotMatch(query('GET /late/'), /loop registration unresolved \(app\/main\.py:52\)/);
  // Routes behind the loops that are not unrolled are missing: the catch-all is only a fallback candidate, partial
  // (the router appended to LATE at app/main.py:51 is also passed to a call, so the handler is left unresolved).
  for (const target of ['GET /gated/reports', 'GET /plugins/x']) {
    const output = query(target);
    assert.match(output, /^# fallback candidate: app\/main.py:45 catch_all /m, output);
    assert.match(output, /^# partial: handler unresolved: only a catch-all route matched while routes are unresolved \(app\/main.py:51\)$/m, output);
    assert.doesNotMatch(output, /^# complete/m);
    for (const line of partials) assert.ok(output.split('\n').includes(line), `${target}: ${line}`);
  }
  // A list changed after the loop, in a function, or by a call it is passed to is not unrolled.
  const main = path.join(cwd, 'app/main.py');
  const original = fs.readFileSync(main, 'utf8');
  for (const change of ['LATE.append(orders.router)\nfor late in LATE:\n    app.include_router(late, prefix="/late")\nLATE.append(items.router)\n',
    'def grow():\n    LATE.append(orders.router)\n\n\nfor late in LATE:\n    app.include_router(late, prefix="/late")\n',
    'register_all(LATE)\nfor late in LATE:\n    app.include_router(late, prefix="/late")\n']) {
    fs.writeFileSync(main, original.replace('LATE.append(orders.router)\nfor late in LATE:\n    app.include_router(late, prefix="/late")\n', change));
    const output = query('GET /late/');
    assert.match(output, /^handler app\/main.py:\d+ catch_all$/m, change);
    assert.match(output, /^# partial: FastAPI loop registration unresolved \(app\/main.py:5\d\)$/m, change);
    assert.doesNotMatch(output, /^# complete/m, change);
    assert.doesNotMatch(lateRoutes(), /GET \/late\//, change);
  }
});

test('FastAPI does not unroll loops whose body mutates an element or calls a helper in an assert', t => {
  const { cwd, query } = wasmProject(t, 'fastapi-loops/resolved');
  const head = 'from fastapi import APIRouter, Depends, FastAPI\nfrom starlette.middleware.gzip import GZipMiddleware\n' +
    'from starlette.middleware.trustedhost import TrustedHostMiddleware\n\n' +
    'def require_admin():\n    pass\n\ndef audit():\n    pass\n\n' +
    'public = APIRouter()\nadmin = APIRouter()\n\n@public.get("/health")\ndef health():\n    return {}\n\n' +
    '@admin.get("/users")\ndef users():\n    return {}\n\napp = FastAPI()\n\n';
  const write = body => fs.writeFileSync(path.join(cwd, 'app/main.py'), head + body);
  // Each iteration appends to the element's dependency list before including the router.
  write('for router, dependencies in [(public, []), (admin, [Depends(require_admin)])]:\n' +
    '    dependencies.append(Depends(audit))\n    app.include_router(router, dependencies=dependencies)\n');
  for (const target of ['GET /health', 'GET /users']) {
    const output = query(target);
    assert.match(output, /^# partial: FastAPI loop registration unresolved/m, output);
    assert.doesNotMatch(output, /^# complete/m, output);
  }
  // An assert runs its call: a registering helper there is not skipped silently.
  write('def register(app):\n    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["*"])\n    return True\n\n' +
    'for router in [public, admin]:\n    assert register(app)\n    app.include_router(router)\n');
  const asserted = query('GET /health');
  assert.match(asserted, /^# partial: FastAPI loop registration unresolved/m, asserted);
  assert.doesNotMatch(asserted, /^# complete/m, asserted);
});

// The shared Python boot evaluator (BootEval). Every positive below was checked against fastapi 0.79.1 / starlette 0.19.1
// by importing the fixture app and listing app.user_middleware and app.routes (see the PR for the script). A value the
// answer rests on that is assumed (a config fallback or file value, an env default) keeps it partial; one that is not
// known keeps the existing partial; neither may end in `# complete`.
function notComplete(output, label = '') {
  assert.doesNotMatch(output, /^# complete/m, `${label}\n${output}`);
}

test('FastAPI boot evaluator reads configparser files and fallbacks, env defaults and dataclass defaults', t => {
  const { cwd, query, edit } = wasmProject(t, 'fastapi-booteval/config');
  const admin = query('GET /admin/admin');
  assert.equal(chainOf(admin), '# route: app/routers/admin.py:6 GET /admin/admin\n' +
    '# partial: config default assumed (app/main.py:29)\n# partial: env default assumed (app/main.py:33)\n' +
    '1 app/main.py:30 middleware CORSMiddleware(allow_origins=["*"]) [app; add_middleware]\n' +
    '2 app/main.py:26 middleware GZipMiddleware [app; add_middleware]\n' +
    'handler app/routers/admin.py:7 admin\n# partial: config default assumed (app/main.py:25)', admin);
  for (const line of ['# assumes [web] gzip=True (app.ini; deployed config may differ)',
    '# assumes [web] cors absent from config files (app.ini) -> fallback True (app/main.py:29)',
    '# assumes ENABLE_TRUSTED unset -> default "0" (app/main.py:33; env may override)',
    '# partial: config default assumed (app/main.py:29)', '# partial: env default assumed (app/main.py:33)']) {
    assert.ok(admin.split('\n').includes(line), `${line}\n${admin}`);
  }
  // A dataclass default read through a helper parameter: the audit router is not included at the defaults.
  const audit = query('GET /audit/audit');
  assert.match(audit, /^# partial: route GET \/audit\/audit \(app\/routers\/audit\.py:6\) behind features\.audit, off at the default config \(app\/main\.py:42\)$/m, audit);
  notComplete(audit);
  // With only exact values (the dataclass default), the answer is complete.
  const main = path.join(cwd, 'app/main.py');
  const original = fs.readFileSync(main, 'utf8');
  const only = original.replace(/^# A key the config file sets[\s\S]*?(?=^# Dataclass field defaults)/m, '');
  fs.writeFileSync(main, only);
  assert.match(query('GET /admin/admin'), /^handler app\/routers\/admin\.py:7 admin\n# complete: indexed backend chains$/m);
  // Not read, so not assumed: the guard stays undecided and the registration stays conditional.
  const undecided = [
    // A project subclass may override the readers.
    ['config = configparser.ConfigParser()', 'class Conf(configparser.ConfigParser):\n    def getboolean(self, *args, **kwargs):\n        return False\n\n\nconfig = Conf()'],
    // The parser is filled from something other than literal files.
    ['config.read("app.ini")', 'config.read("app.ini")\nconfig.read_dict({"web": {"gzip": "no"}})'],
    // No fallback: a missing key raises.
    ['config.getboolean("web", "gzip", fallback=False)', 'config.getboolean("web", "gzip")'],
    // A receiver of unknown type.
    ['config.getboolean("web", "gzip", fallback=False)', 'settings_store.getboolean("web", "gzip", fallback=False)']
  ];
  for (const [from, to] of undecided) {
    const content = original.replace(from, to).replace('from .routers import', 'from store import settings_store\nfrom .routers import');
    fs.writeFileSync(main, content);
    const line = content.split('\n').findIndex(text => text.includes('app.add_middleware(GZipMiddleware)')) + 1;
    const output = query('GET /public');
    assert.ok(output.split('\n').includes(`# partial: conditional registration (app/main.py:${line})`), `${to}\n${output}`);
    assert.doesNotMatch(output, /# assumes \[web\] gzip/, to);
    notComplete(output, to);
  }
  // A dataclass field that may be set elsewhere, or after construction, has no known default.
  for (const [from, to] of [
    ['    admin: bool = True\n', '    admin: bool = field(default_factory=lambda: True)\n'],
    ['    audit: bool = False\n', '    audit: bool = False\n\n    def __post_init__(self):\n        self.admin = False\n'],
    ['app = FastAPI()\n', 'app = FastAPI()\n\n\ndef disable(features):\n    features.admin = False\n']]) {
    fs.writeFileSync(main, only.replace(from, to).replace('from dataclasses import dataclass', 'from dataclasses import dataclass, field'));
    const output = query('GET /admin/admin');
    assert.match(output, /^# partial: conditional registration \(app\/main\.py:\d+\)$/m, `${to}\n${output}`);
    notComplete(output, to);
  }
  // An env file that sets the variable: its value is used, and the answer stays partial.
  fs.writeFileSync(main, original);
  fs.writeFileSync(path.join(cwd, '.env'), 'ENABLE_TRUSTED=1\n');
  const env = query('GET /public');
  assert.match(env, /^1 app\/main\.py:34 middleware TrustedHostMiddleware\(allowed_hosts=\["example\.com"\]\) \[app; add_middleware\]$/m, env);
  assert.match(env, /^# assumes ENABLE_TRUSTED="1" \(\.env; env may override\)$/m, env);
  notComplete(env);
  edit('.env', () => '');
});

test('FastAPI boot evaluator unrolls loops over appended lists, function and method returns, comprehensions and continue guards', t => {
  const { cwd, query } = wasmProject(t, 'fastapi-booteval/loops');
  const middleware = '1 app/main.py:25 middleware TrustedHostMiddleware [app; add_middleware]\n' +
    '2 app/main.py:25 middleware GZipMiddleware [app; add_middleware]\n';
  const complete = '# complete: indexed backend chains';
  assert.equal(chainOf(query('GET /mod/alpha')), '# route: app/routers/alpha.py:6 GET /mod/alpha\n' + middleware + 'handler app/routers/alpha.py:7 alpha\n' + complete);
  // The appended router: the append call receives a router, which keeps its own partial.
  assert.equal(chainOf(query('GET /mod/beta')), '# route: app/routers/beta.py:6 GET /mod/beta\n' + middleware +
    'handler app/routers/beta.py:7 beta\n# partial: router passed to an unresolved call (app/main.py:12)');
  for (const [target, name] of [['GET /core/core', 'core'], ['GET /extra/extra', 'extra'], ['GET /c/gamma/gamma', 'gamma'], ['GET /on/gamma/gamma', 'gamma']]) {
    assert.equal(chainOf(query(target)), `# route: app/routers/${name}.py:6 ${target}\n` + middleware + `handler app/routers/${name}.py:7 ${name}\n` + complete);
  }
  // The element its guard skips is not registered at the default config.
  const delta = query('GET /on/delta/delta');
  assert.match(delta, /^# partial: route GET \/on\/delta\/delta \(app\/routers\/delta\.py:6\) behind ENABLED\[name\], off at the default config \(app\/main\.py:39\)$/m, delta);
  notComplete(delta);
  const main = path.join(cwd, 'app/main.py'), plugins = path.join(cwd, 'app/plugins.py');
  const original = fs.readFileSync(main, 'utf8'), manager = fs.readFileSync(plugins, 'utf8');
  const loop = 'for router in ROUTERS:\n    app.include_router(router, prefix="/mod")\n';
  // Lists whose items are not known where the loop reads them: the loop stays partial.
  const cases = [
    ['appended after the loop', main, original.replace(loop, loop + 'ROUTERS.append(gamma.router)\n'), 'GET /mod/alpha', 13],
    ['appended in a function', main, original.replace(loop, 'def grow():\n    ROUTERS.append(gamma.router)\n\n\n' + loop), 'GET /mod/alpha', 17],
    ['passed to a call', main, original.replace(loop, 'print(ROUTERS)\n' + loop), 'GET /mod/alpha', 14],
    ['aliased', main, original.replace(loop, 'OTHER = ROUTERS\n' + loop), 'GET /mod/alpha', 14],
    ['more than 64 items', main, original.replace('ROUTERS = [alpha.router]', `ROUTERS = [${Array(65).fill('alpha.router').join(', ')}]`), 'GET /mod/alpha', 13],
    ['a generator', main, original.replace('    return middleware\n', '    yield from middleware\n'), 'GET /mod/alpha', 24],
    ['a skip guard not decided at boot', main, original.replace('if not ENABLED[name]:', 'if not input(name):'), 'GET /on/gamma/gamma', 38],
    ['a break', main, original.replace('        continue\n', '        break\n'), 'GET /on/gamma/gamma', 38],
    ['a class with __getattr__', plugins, manager.replace('class Manager:\n', 'class Manager:\n    def __getattr__(self, name):\n        return lambda: []\n\n'), 'GET /core/core', 29]
  ];
  for (const [label, file, content, target, line] of cases) {
    fs.writeFileSync(main, original);
    fs.writeFileSync(plugins, manager);
    fs.writeFileSync(file, content);
    const output = query(target);
    assert.ok(output.split('\n').includes(`# partial: FastAPI loop registration unresolved (app/main.py:${line})`), `${label}\n${output}`);
    notComplete(output, label);
  }
});

test('FastAPI boot evaluator follows an app factory past an early return its argument decides and include_router through helpers', t => {
  const { cwd, query } = wasmProject(t, 'fastapi-booteval/factories');
  const chain = '1 app/registry.py:11 middleware GZipMiddleware [app; add_middleware]\n';
  for (const name of ['api', 'admin']) {
    assert.equal(chainOf(query(`GET /v1/${name}`)), `# route: app/routers/${name}.py:6 GET /v1/${name}\n` + chain +
      `handler app/routers/${name}.py:7 ${name}\n# complete: indexed backend chains`);
  }
  const main = path.join(cwd, 'app/main.py');
  const original = fs.readFileSync(main, 'utf8');
  // An early return decided by an env default: followed, under that assumption.
  fs.writeFileSync(main, 'import os\n' + original.replace('if mode == "test":', 'if os.getenv("TEST_MODE") == "1":'));
  const env = query('GET /v1/api');
  assert.match(env, /^handler app\/routers\/api\.py:7 api$/m, env);
  assert.match(env, /^# assumes TEST_MODE unset -> default None \(app\/main\.py:9; env may override\)$/m, env);
  assert.match(env, /^# partial: env default assumed \(app\/main\.py:9\)$/m, env);
  notComplete(env);
  // One not decided at boot returns on some paths only: no app is chosen.
  fs.writeFileSync(main, original.replace('if mode == "test":', 'if mode == input():'));
  const open = query('GET /v1/api');
  assert.match(open, /conditional factory return unresolved|FastAPI app registration unresolved/, open);
  notComplete(open);
});

test('FastAPI boot evaluator reads a uvicorn.run target built from constants', t => {
  const { cwd, query } = wasmProject(t, 'fastapi-booteval/launch');
  assert.equal(chainOf(query('GET /api')), '# route: app/routers/api.py:6 GET /api\nhandler app/routers/api.py:7 api\n# complete: indexed backend chains');
  // A target read from the environment is not exact: both apps stay candidates.
  const serve = path.join(cwd, 'serve.py');
  fs.writeFileSync(serve, fs.readFileSync(serve, 'utf8').replace('MODULE = "app.main"', 'import os\nMODULE = os.getenv("APP_MODULE", "app.main")'));
  const output = query('GET /api');
  assert.match(output, /^# partial: uvicorn target unresolved or conflicting \(serve\.py:\d+\)$/m, output);
  notComplete(output);
});

test('FastAPI boot evaluator reports running out of fuel as a partial', t => {
  process.env.NEORION_PY_FUEL = '3';
  t.after(() => { delete process.env.NEORION_PY_FUEL; });
  const { query } = wasmProject(t, 'fastapi-booteval/loops');
  const output = query('GET /extra/extra');
  assert.match(output, /^# partial: Python boot evaluation fuel exhausted \(app\/[\w/]+\.py:\d+\)$/m, output);
  notComplete(output);
});

test('FastAPI boot evaluator binds annotated *args/**kwargs parameters and keeps unbindable helpers partial', t => {
  // Checked against fastapi 0.79.1: GET /v1/api and GET /v1/admin (through include(..., *tags: str)) and GET /late/admin
  // (registered by the helper whose call is the return value of setup()).
  const { cwd, query } = wasmProject(t, 'fastapi-booteval/factories');
  const registry = path.join(cwd, 'app/registry.py');
  fs.writeFileSync(registry, fs.readFileSync(registry, 'utf8').replace('include(target, router)\n', 'include(target, router, "v1")\n')
    .replace('def include(target, router):', 'def include(target, router, *tags: str, **options: object):'));
  assert.match(query('GET /v1/api'), /^handler app\/routers\/api\.py:7 api\n# complete: indexed backend chains$/m);
  // A registering helper reached only through a returned call: its annotated *names parameter must not stop the search.
  fs.writeFileSync(path.join(cwd, 'app/main.py'), 'from fastapi import FastAPI\n\nfrom .routers import admin, api\n\n' +
    'app = FastAPI()\napp.include_router(api.router, prefix="/v1")\n\n\ndef audit(*names: str):\n' +
    '    app.include_router(admin.router, prefix="/late")\n    return names\n\n\ndef setup():\n    return audit("admin")\n\n\nsetup()\n');
  const output = query('GET /v1/api');
  assert.match(output, /^# partial: FastAPI registration in unexecuted expression unresolved \(app\/main\.py:15\)$/m, output);
  notComplete(output);
});

// A FastAPI project of just `files` (plus the verified fastapi/starlette pin).
function bootProject(t, files) {
  const result = wasmProject(t, 'fastapi-booteval/launch');
  for (const entry of fs.readdirSync(result.cwd)) if (entry !== 'pyproject.toml') fs.rmSync(path.join(result.cwd, entry), { recursive: true });
  for (const [file, content] of Object.entries({ 'app/__init__.py': '', ...files })) {
    fs.mkdirSync(path.dirname(path.join(result.cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(result.cwd, file), content);
  }
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(result.cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(result.cwd, file), content);
  };
  return { ...result, write };
}

const pyRouter = (name, route) => `from fastapi import APIRouter\n\nrouter = APIRouter()\n\n\n@router.get("${route}")\ndef ${name}():\n    return {}\n`;

test('FastAPI boot evaluator reads a settings default unless a validator may write that field', t => {
  // pydantic v1 BaseSettings: a root validator that writes EMAILS_FROM_NAME leaves API_V1_STR at its default.
  const settings = 'from pydantic import BaseSettings, root_validator\n\n\nclass Settings(BaseSettings):\n    API_V1_STR: str = "/api/v1"\n' +
    '    EMAILS_FROM_NAME: str = ""\n\n    @root_validator\n    def names(cls, values):\n        values["EMAILS_FROM_NAME"] = "x"\n        return values\n\n\nsettings = Settings()\n';
  const { query, write } = bootProject(t, {
    'app/config.py': settings, 'app/users.py': pyRouter('users', '/users'),
    'app/main.py': 'from fastapi import FastAPI\nfrom app.config import settings\nfrom app.users import router\n\napp = FastAPI()\napp.include_router(router, prefix=settings.API_V1_STR)\n'
  });
  const kept = query('GET /api/v1/users');
  assert.match(kept, /^# route: app\/users\.py:6 GET \/api\/v1\/users$/m, kept);
  assert.match(kept, /^# assumes default settings\.API_V1_STR="\/api\/v1" \(app\/config\.py:5; env may override\)$/m, kept);
  // A validator that writes the field, returns a new object, or validates it (BaseSettings validates defaults).
  for (const change of ['values["API_V1_STR"] = "/v2"', 'return {k: v for k, v in values.items()}']) {
    write('app/config.py', settings.replace('values["EMAILS_FROM_NAME"] = "x"', change));
    const out = query('GET /api/v1/users');
    assert.match(out, /^# partial: prefix unresolved \(app\/main\.py:6\)$/m, `${change}\n${out}`);
    notComplete(out, change);
  }
  write('app/config.py', settings.replaceAll('root_validator', 'validator').replace('@validator', '@validator("API_V1_STR")'));
  assert.match(query('GET /api/v1/users'), /^# partial: prefix unresolved \(app\/main\.py:6\)$/m);
});

test('FastAPI boot evaluator does not replay a module list past a call that may read it', t => {
  // fastapi 0.79.1: create_app() runs before ROUTERS.append(debug.router), so /api/debug is not served.
  const main = 'from fastapi import FastAPI\nfrom app import users, debug\n\nROUTERS = [users.router]\n\n\ndef create_app():\n' +
    '    application = FastAPI()\n    for r in ROUTERS:\n        application.include_router(r, prefix="/api")\n    return application\n\n\n' +
    'app = create_app()\nROUTERS.append(debug.router)\n';
  const { query, write } = bootProject(t, { 'app/main.py': main, 'app/users.py': pyRouter('users', '/users'), 'app/debug.py': pyRouter('debug_ep', '/debug') });
  for (const target of ['GET /api/debug', 'GET /api/users']) {
    const out = query(target);
    assert.match(out, /^# partial: FastAPI loop registration unresolved \(app\/main\.py:9\)$/m, out);
    assert.doesNotMatch(out, /^handler app\/debug\.py/m, out);
    notComplete(out, target);
  }
  // Appended before the call, the router is served (the append keeps its own partial: a router passed to a call).
  write('app/main.py', main.replace('app = create_app()\nROUTERS.append(debug.router)\n', 'ROUTERS.append(debug.router)\napp = create_app()\n'));
  const appended = query('GET /api/debug');
  assert.match(appended, /^handler app\/debug\.py:7 debug_ep\n# partial: router passed to an unresolved call \(app\/main\.py:14\)$/m, appended);
  assert.doesNotMatch(appended, /loop registration unresolved/, appended);
  // A dependency list read through a helper while building the router, then appended to.
  write('app/main.py', 'from fastapi import FastAPI, APIRouter, Depends\n\n\ndef auth():\n    return 1\n\n\ndef audit():\n    return 1\n\n\n' +
    'DEPS = [Depends(auth)]\n\n\ndef get_deps():\n    return DEPS\n\n\nrouter = APIRouter(dependencies=get_deps())\nDEPS.append(Depends(audit))\n\n\n' +
    '@router.get("/items")\ndef items():\n    return {}\n\n\napp = FastAPI()\napp.include_router(router)\n');
  const deps = query('GET /items');
  assert.match(deps, /^# partial: dependencies list unresolved \(app\/main\.py:19\)$/m, deps);
  assert.doesNotMatch(deps, /dependency audit/, deps);
});

test('FastAPI boot evaluator keeps the assumptions behind an empty iterable', t => {
  const { query, write } = bootProject(t, {
    'app/main.py': 'import os\nfrom fastapi import FastAPI\nfrom starlette.middleware.cors import CORSMiddleware\n\n\ndef get_middlewares():\n' +
      '    return [CORSMiddleware] if os.getenv("ENABLE_CORS", "false") == "true" else []\n\n\napp = FastAPI()\nfor cls in get_middlewares():\n' +
      '    app.add_middleware(cls)\n\n\n@app.get("/health")\ndef health():\n    return {}\n'
  });
  const empty = query('GET /health');
  assert.match(empty, /^# partial: FastAPI loop registration unresolved \(app\/main\.py:11\)$/m, empty);
  notComplete(empty);
  // `custom() or [default]`: the default list is used because custom() was empty under an env assumption.
  write('app/main.py', 'import os\nfrom fastapi import FastAPI\nfrom app.routers import router as a, extra\n\n\ndef custom_routers():\n' +
    '    if os.getenv("USE_CUSTOM") == "1":\n        return [extra]\n    return []\n\n\napp = FastAPI()\nfor r in custom_routers() or [a]:\n    app.include_router(r)\n');
  write('app/routers.py', pyRouter('default_ep', '/default') + '\n\nextra = APIRouter()\n\n\n@extra.get("/default")\ndef extra_ep():\n    return {}\n');
  const fallback = query('GET /default');
  assert.match(fallback, /^# assumes USE_CUSTOM unset -> default None \(app\/main\.py:7; env may override\)$/m, fallback);
  assert.match(fallback, /^handler app\/routers\.py:7 default_ep$/m, fallback);
  notComplete(fallback);
});

test('FastAPI boot evaluator does not read a container some use may change in place', t => {
  const admin = 'from fastapi import FastAPI, APIRouter\n\nadmin_router = APIRouter()\n\n\n@admin_router.get("/admin")\ndef admin():\n    return {}\n\n\n';
  const conditional = /^handler app\/main\.py:7 admin \[cond\]$/m;
  const { query, write } = bootProject(t, {
    'app/main.py': admin + 'def disable_admin(flags):\n    flags["admin"] = False\n\n\ndef create_app():\n    app = FastAPI()\n    flags = {"admin": True}\n' +
      '    disable_admin(flags)\n    if flags["admin"]:\n        app.include_router(admin_router)\n    return app\n\n\napp = create_app()\n'
  });
  for (const [label, source] of [
    ['local dict passed to a helper', null],
    ['module dict from a call, then a key stored', admin + 'def default_flags():\n    return {"admin": True}\n\n\nFLAGS = default_flags()\nFLAGS["admin"] = False\n\napp = FastAPI()\nif FLAGS["admin"]:\n    app.include_router(admin_router)\n'],
    ['module list from +, then appended', admin + 'ITEMS = ["a"] + ["b"]\nITEMS.append("c")\n\napp = FastAPI()\nif ITEMS == ["a", "b"]:\n    app.include_router(admin_router)\n'],
    ['set compared as a set', admin + 'ROLES = {"admin", "user"}\n\napp = FastAPI()\nif ROLES != {"user", "admin"}:\n    app.include_router(admin_router)\n'],
    ['tuple is not a list', admin + 'ROLES = ("admin",)\n\napp = FastAPI()\nif ROLES == ["admin"]:\n    app.include_router(admin_router)\n']]) {
    if (source) write('app/main.py', source);
    const out = query('GET /admin');
    if (label === 'set compared as a set' || label === 'tuple is not a list') {
      assert.match(out, /^# partial: route GET \/admin \(app\/main\.py:6\) behind .*, off at the default config/m, `${label}\n${out}`);
    } else {
      assert.match(out, conditional, `${label}\n${out}`);
      notComplete(out, label);
    }
  }
  // A module constant another module stores as an attribute (`config.ADMIN_ENABLED = False`).
  write('app/config.py', 'ADMIN_ENABLED = True\n');
  write('app/cli.py', 'from app import config\n\n\ndef main():\n    config.ADMIN_ENABLED = False\n');
  write('app/main.py', admin.replace('from fastapi', 'from app import config\nfrom fastapi') + 'app = FastAPI()\nif config.ADMIN_ENABLED:\n    app.include_router(admin_router)\n');
  const stored = query('GET /admin');
  assert.match(stored, /^handler app\/main\.py:8 admin \[cond\]$/m, stored);
  notComplete(stored);
  // An alias another module imports a list under and appends to.
  write('app/cli.py', '');
  write('app/plugins.py', 'from app.r import public\n\nROUTERS = [public]\n');
  write('app/patch.py', 'from app.plugins import ROUTERS as R\nfrom app.r import secret\n\nR.append(secret)\n');
  write('app/r.py', 'from fastapi import APIRouter\n\npublic = APIRouter()\nsecret = APIRouter()\n\n\n@public.get("/public")\ndef pub():\n    return {}\n\n\n' +
    '@secret.get("/secret")\ndef sec():\n    return {}\n');
  write('app/main.py', 'from fastapi import FastAPI\nimport app.patch\nfrom app.plugins import ROUTERS\n\napp = FastAPI()\nfor r in ROUTERS:\n    app.include_router(r)\n');
  for (const target of ['GET /public', 'GET /secret']) {
    const out = query(target);
    assert.match(out, /^# partial: FastAPI loop registration unresolved \(app\/main\.py:6\)$/m, out);
    notComplete(out, target);
  }
});

test('FastAPI boot evaluator reads a rebound parameter through the rebinding, never as its default', t => {
  const { query, write } = bootProject(t, {
    'app/main.py': 'from fastapi import FastAPI\nfrom app.r import router\n\n\ndef mount_api(app, prefix="/api"):\n    prefix = prefix + "/v1"\n' +
      '    app.include_router(router, prefix=prefix)\n\n\napp = FastAPI()\nmount_api(app)\n',
    'app/r.py': pyRouter('items', '/items')
  });
  assert.match(query('GET /api/v1/items'), /^handler app\/r\.py:7 items\n# complete: indexed backend chains$/m);
  assert.doesNotMatch(query('GET /api/items'), /^handler /m);
  write('app/main.py', 'from fastapi import FastAPI, Depends\n\n\ndef dep_a():\n    return 1\n\n\ndef dep_b():\n    return 2\n\n\n' +
    'def make_dep(checker=dep_a):\n    if True:\n        checker = dep_b\n    return checker\n\n\napp = FastAPI()\n\n\n@app.get("/items")\ndef items(x=Depends(make_dep())):\n    return {}\n');
  const dep = query('GET /items');
  assert.doesNotMatch(dep, /-> dep_a/, dep);
  assert.match(dep, /^# partial: dependency factory not resolved \(app\/main\.py:22\)$/m, dep);
});

test('FastAPI boot evaluator reads configparser files only in the order and form Python reads them', t => {
  const tail = '\napp = FastAPI()\nif config.getboolean("web", "gzip", fallback=False):\n    app.add_middleware(GZipMiddleware)\n\n\n@app.get("/public")\ndef public():\n    return {}\n';
  const head = 'import os\nimport configparser\nfrom fastapi import FastAPI\nfrom starlette.middleware.gzip import GZipMiddleware\n\n';
  const { query, write } = bootProject(t, { 'prod.ini': '[web]\ngzip = true\n', 'app/main.py': head + 'config = configparser.ConfigParser()\nconfig.read("prod.ini")\n' + tail });
  assert.match(query('GET /public'), /^# assumes \[web\] gzip=True \(prod\.ini; deployed config may differ\)$/m);
  for (const [label, body] of [
    ['read under a condition', 'config = configparser.ConfigParser()\nif os.getenv("ENV") == "prod":\n    config.read("prod.ini")\n'],
    ['read in an uncalled function', 'config = configparser.ConfigParser()\n\n\ndef load():\n    config.read("prod.ini")\n'],
    ['passed to a helper that writes it', 'def disable(c):\n    c.set("web", "gzip", "false")\n\n\nconfig = configparser.ConfigParser()\nconfig.read("prod.ini")\ndisable(config)\n']]) {
    write('app/main.py', head + body + tail);
    const out = query('GET /public');
    assert.match(out, /^1 app\/main\.py:\d+ middleware GZipMiddleware \[app; add_middleware\] \[cond\]$/m, `${label}\n${out}`);
    assert.doesNotMatch(out, /# assumes \[web\]/, label);
    notComplete(out, label);
  }
  // Read after the guard: the guard sees no file, so the fallback.
  write('app/main.py', head + 'config = configparser.ConfigParser()\n' + tail + 'config.read("prod.ini")\n');
  assert.match(query('GET /public'), /^# assumes \[web\] gzip absent from config files \(no file read\) -> fallback False/m);
  // configparser merges files first: a section option in any file beats [DEFAULT] in a later one.
  write('override.ini', '[DEFAULT]\ngzip = false\n');
  write('app/main.py', head + 'config = configparser.ConfigParser()\nconfig.read(["prod.ini", "override.ini"])\n' + tail);
  assert.match(query('GET /public'), /^# assumes \[web\] gzip=True \(prod\.ini; deployed config may differ\)$/m);
});

test('FastAPI path prefixes come from the boot evaluator: exact dataclass defaults, no default the run env sets', t => {
  const { query, write } = bootProject(t, {
    'app/main.py': 'from dataclasses import dataclass\nfrom fastapi import FastAPI, APIRouter\n\n\n@dataclass\nclass Config:\n    prefix: str = "/api"\n\n\n' +
      'router = APIRouter(prefix=Config().prefix)\n\n\n@router.get("/users")\ndef users():\n    return {}\n\n\napp = FastAPI()\napp.include_router(router)\n'
  });
  const exact = query('GET /api/users');
  assert.doesNotMatch(exact, /# assumes/, exact);
  assert.match(exact, /^# complete: indexed backend chains$/m, exact);
  write('Dockerfile', 'FROM python:3.11\nENV API_PREFIX=/v2\nCMD ["uvicorn", "app.main:app"]\n');
  write('app/main.py', 'from pydantic import BaseSettings\nfrom fastapi import FastAPI\nfrom app.r import router\n\n\nclass Settings(BaseSettings):\n' +
    '    api_prefix: str = "/api"\n\n\nsettings = Settings()\napp = FastAPI()\napp.include_router(router, prefix=settings.api_prefix)\n');
  write('app/r.py', pyRouter('items', '/items'));
  const env = query('GET /api/items');
  assert.match(env, /^# partial: prefix unresolved \(app\/main\.py:12\)$/m, env);
  assert.doesNotMatch(env, /assumes default/, env);
});

const pyGzip = 'from starlette.middleware.gzip import GZipMiddleware\n';
const pyTrusted = 'from starlette.middleware.trustedhost import TrustedHostMiddleware\n';
const pyPing = '\n\n@app.get("/ping")\ndef ping():\n    return {}\n';
const pyAdmin = 'from fastapi import FastAPI, APIRouter\n\nadmin_router = APIRouter()\n\n\n@admin_router.get("/admin")\ndef admin():\n    return {}\n\n\n';

test('FastAPI boot evaluator refuses a module container another module may change through a helper, an alias or getattr', t => {
  // Checked with stub fastapi/starlette modules: each plugin adds TrustedHostMiddleware (or turns gzip on) at import.
  const registry = pyGzip + '\nMIDDLEWARE = [GZipMiddleware]\nFEATURES = {"gzip": False}\n';
  const loop = 'from fastapi import FastAPI\nfrom app import plugins\nfrom app.registry import MIDDLEWARE\n\napp = FastAPI()\nfor cls in MIDDLEWARE:\n    app.add_middleware(cls)\n' + pyPing;
  const plugin = body => 'from app import registry\n' + pyTrusted + body;
  const { query, write } = bootProject(t, { 'app/registry.py': registry, 'app/main.py': loop, 'app/plugins.py': plugin('print(len(registry.MIDDLEWARE))\n') });
  // A read that cannot change it keeps the loop exact.
  assert.match(query('GET /ping'), /^1 app\/main\.py:7 middleware GZipMiddleware \[app; add_middleware\]\nhandler app\/main\.py:11 ping\n# complete/m);
  for (const [label, body] of [
    ['passed to a helper of another module', null],
    ['local alias appended to', 'target = registry.MIDDLEWARE\ntarget.append(TrustedHostMiddleware)\n'],
    ['getattr of the module', 'getattr(registry, "MIDDLEWARE").append(TrustedHostMiddleware)\n'],
    ['loop target appended to', 'for l in (registry.MIDDLEWARE,):\n    l.append(TrustedHostMiddleware)\n'],
    ['alias extended with +=', 'mw = registry.MIDDLEWARE\nmw += [TrustedHostMiddleware]\n']]) {
    if (body) write('app/plugins.py', plugin(body));
    else {
      write('app/security.py', pyTrusted + '\n\ndef add_security(stack):\n    stack.insert(0, TrustedHostMiddleware)\n');
      write('app/plugins.py', 'from app.registry import MIDDLEWARE\nfrom app.security import add_security\n\nadd_security(MIDDLEWARE)\n');
    }
    const out = query('GET /ping');
    assert.match(out, /^# partial: FastAPI loop registration unresolved \(app\/main\.py:6\)$/m, `${label}\n${out}`);
    notComplete(out, label);
  }
  // A dict turned on through an alias in another module: the guard is undecided.
  write('app/plugins.py', plugin('feats = registry.FEATURES\nfeats["gzip"] = True\n'));
  write('app/main.py', 'from fastapi import FastAPI\nfrom app import registry, plugins\n' + pyGzip + '\napp = FastAPI()\nif registry.FEATURES["gzip"]:\n    app.add_middleware(GZipMiddleware)\n' + pyPing);
  const dict = query('GET /ping');
  assert.match(dict, /^1 app\/main\.py:7 middleware GZipMiddleware \[app; add_middleware\] \[cond\]$/m, dict);
  notComplete(dict);
});

test('FastAPI boot evaluator reads a value as of its guard: later uses and tuples of scalars do not refuse it', t => {
  // A helper returning () when SERVER_ROOT_PATHS is unset, then passed to the middleware it guards.
  const { query, write } = bootProject(t, {
    'app/main.py': 'import os\nfrom fastapi import FastAPI\n' + pyGzip + '\n\ndef get_server_root_paths():\n    configured = os.getenv("SERVER_ROOT_PATHS", "")\n' +
      '    if not configured.strip():\n        return ()\n    return tuple(configured.split(","))\n\n\napp = FastAPI()\n_root_paths = get_server_root_paths()\n' +
      'if _root_paths:\n    app.add_middleware(GZipMiddleware, root_paths=_root_paths)\n' + pyPing
  });
  const tuple = query('GET /ping');
  assert.match(tuple, /^# assumes SERVER_ROOT_PATHS unset -> default "" \(app\/main\.py:7; env may override\)$/m, tuple);
  assert.doesNotMatch(tuple, /middleware GZipMiddleware/, tuple);
  for (const [label, source, note] of [
    ['list read by the guard, passed on after it', 'import os\nfrom fastapi import FastAPI\nfrom starlette.middleware.cors import CORSMiddleware\n\n' +
      'ALLOWED_ORIGINS = [o for o in os.getenv("CORS_ORIGINS", "").split(",") if o]\napp = FastAPI()\nif ALLOWED_ORIGINS:\n' +
      '    app.add_middleware(CORSMiddleware, allow_origins=ALLOWED_ORIGINS)\n' + pyPing, /^# assumes CORS_ORIGINS unset -> default ""/m],
    ['tuple passed to print', 'from fastapi import FastAPI\n' + pyGzip + '\nMODES = ("prod", "staging")\nprint(MODES)\napp = FastAPI()\n' +
      'if "dev" in MODES:\n    app.add_middleware(GZipMiddleware)\n' + pyPing, /^# assumes "dev" in MODES is false/m],
    ['dict printed after the guard', 'from fastapi import FastAPI\n' + pyGzip + '\nFLAGS = {"gzip": False}\napp = FastAPI()\nif FLAGS["gzip"]:\n' +
      '    app.add_middleware(GZipMiddleware)\nprint(FLAGS)\n' + pyPing, /^# assumes FLAGS\["gzip"\] is false/m]]) {
    write('app/main.py', source);
    const out = query('GET /ping');
    assert.match(out, note, `${label}\n${out}`);
    assert.doesNotMatch(out, /^1 /m, `${label}\n${out}`);
  }
  // Changed before the guard, or in a loop around it, the value is not read.
  write('app/main.py', 'from fastapi import FastAPI\n' + pyGzip + '\nFLAGS = {"gzip": False}\nprint(FLAGS)\napp = FastAPI()\nif FLAGS["gzip"]:\n    app.add_middleware(GZipMiddleware)\n' + pyPing);
  assert.match(query('GET /ping'), /^1 app\/main\.py:8 middleware GZipMiddleware \[app; add_middleware\] \[cond\]$/m);
});

test('FastAPI boot evaluator follows nested and aliased in-place changes, and module stores only on the module object', t => {
  const conditional = /^handler app\/main\.py:7 admin \[cond\]$/m;
  const tail = 'app = FastAPI()\nif CONFIG["features"]["admin"]:\n    app.include_router(admin_router)\n';
  const { query, write } = bootProject(t, { 'app/main.py': pyAdmin + 'CONFIG = {"features": {"admin": True}}\nCONFIG["features"]["admin"] = False\n' + tail });
  for (const [label, change] of [['nested subscript store', null], ['alias of an element', 'features = CONFIG["features"]\nfeatures["admin"] = False\n'],
    ['element from get()', 'CONFIG.get("features")["admin"] = False\n'], ['loop over values()', 'for f in CONFIG.values():\n    f["admin"] = False\n']]) {
    if (change) write('app/main.py', pyAdmin + 'CONFIG = {"features": {"admin": True}}\n' + change + tail);
    const out = query('GET /admin');
    assert.match(out, conditional, `${label}\n${out}`);
    notComplete(out, label);
  }
  // `obj.DEBUG = True` on an instance another module imports is not a store on app.main's DEBUG.
  write('app/cfg.py', 'class Obj:\n    DEBUG = False\n\n\nobj = Obj()\n');
  write('app/other.py', 'from app.cfg import obj\n\nobj.DEBUG = True\n');
  write('app/main.py', 'from fastapi import FastAPI\n' + pyGzip + 'from app import other\n\nDEBUG = False\napp = FastAPI()\nif DEBUG:\n    app.add_middleware(GZipMiddleware)\n' + pyPing);
  const instance = query('GET /ping');
  assert.match(instance, /^# assumes DEBUG is false \(app\/main\.py:7\)$/m, instance);
  assert.match(instance, /^# complete: indexed backend chains$/m, instance);
  // A chained or walrus rebinding of a module flag leaves it unread.
  for (const rebind of ['other = ENABLE_ADMIN = False\n', '_ = (ENABLE_ADMIN := False)\n', 'ENABLE_ADMIN, other = False, 1\n']) {
    write('app/main.py', pyAdmin + 'ENABLE_ADMIN = True\n' + rebind + 'app = FastAPI()\nif ENABLE_ADMIN:\n    app.include_router(admin_router)\n');
    const out = query('GET /admin');
    assert.match(out, conditional, `${rebind}\n${out}`);
    notComplete(out, rebind);
  }
});

test('FastAPI dependency lists, constructor options, path names, docs paths and launch targets are read through the boot evaluator', t => {
  const { query, write } = bootProject(t, {
    'app/deps.py': 'from fastapi import Depends\n\n\ndef auth():\n    return 1\n\n\nDEPS = [Depends(auth)]\n',
    'app/patch.py': 'from fastapi import Depends\nfrom app.deps import DEPS\n\n\ndef admin():\n    return 1\n\n\nDEPS.append(Depends(admin))\n',
    'app/main.py': 'from fastapi import FastAPI, APIRouter\nfrom app.deps import DEPS\nfrom app import patch\n\nrouter = APIRouter(dependencies=DEPS)\n\n\n' +
      '@router.get("/items")\ndef items():\n    return {}\n\n\napp = FastAPI()\napp.include_router(router)\n'
  });
  const deps = query('GET /items');
  assert.match(deps, /^# partial: dependencies list unresolved \(app\/main\.py:5\)$/m, deps);
  write('app/patch.py', '');
  assert.match(query('GET /items'), /^1 app\/deps\.py:8 dependency auth \[router; via router dependencies; def app\/deps\.py:4\]$/m);
  // `FastAPI(**APP_KWARGS)` where another module stores a middleware list in it.
  write('app/opts.py', 'APP_KWARGS = {"title": "x"}\n');
  write('app/main.py', 'from fastapi import FastAPI\nfrom app import patch\nfrom app.opts import APP_KWARGS\n\napp = FastAPI(**APP_KWARGS)\n\n\n@app.post("/items")\ndef items():\n    return {}\n');
  assert.match(query('POST /items'), /^handler app\/main\.py:9 items\n# complete/m);
  write('app/patch.py', 'from starlette.middleware import Middleware\n' + pyGzip + 'from app.opts import APP_KWARGS\n\nAPP_KWARGS["middleware"] = [Middleware(GZipMiddleware)]\n');
  const kwargs = query('POST /items');
  assert.match(kwargs, /^# partial: constructor options spread unresolved \(app\/main\.py:5\)$/m, kwargs);
  // A prefix constant a function rebinds with `global`.
  write('app/config.py', 'PREFIX = "/api"\n\n\ndef override():\n    global PREFIX\n    PREFIX = "/v2"\n\n\noverride()\n');
  write('app/r.py', pyRouter('items', '/items'));
  write('app/main.py', 'from fastapi import FastAPI\nfrom app.config import PREFIX\nfrom app.r import router\n\napp = FastAPI()\napp.include_router(router, prefix=PREFIX)\n');
  const prefix = query('GET /v2/items');
  assert.match(prefix, /^# partial: prefix unresolved \(app\/main\.py:6\)$/m, prefix);
  // docs_url decided by a constant: no built-in docs route.
  write('app/main.py', 'from fastapi import FastAPI\n\nDISABLE_DOCS = True\nDOCS_URL = None if DISABLE_DOCS else "/docs"\napp = FastAPI(docs_url=DOCS_URL)\n\n\n' +
    '@app.get("/{path:path}")\ndef page(path: str):\n    return {}\n');
  assert.doesNotMatch(query('GET /docs'), /built-in docs route/);
  // uvicorn.run(get_target()) picks app.main:app over app.admin:app.
  write('app/main.py', 'from fastapi import FastAPI\n\napp = FastAPI()\n\n\n@app.get("/items")\ndef items():\n    return {}\n');
  write('app/admin.py', 'from fastapi import FastAPI\n\napp = FastAPI()\n\n\n@app.get("/items")\ndef items2():\n    return {}\n');
  write('serve.py', 'import uvicorn\n\n\ndef get_target():\n    return "app.main:app"\n\n\nuvicorn.run(get_target())\n');
  assert.match(query('GET /items'), /^handler app\/main\.py:7 items\n# complete/m);
});

test('FastAPI keeps registrations on a rebound router parameter, names comprehension elements and finds a factory app built in a branch', t => {
  const { query, write } = bootProject(t, {
    'app/main.py': 'from fastapi import FastAPI\n' + pyGzip + '\n\ndef register(app, fallback=None):\n    if fallback is not None:\n        app = fallback\n' +
      '    app.add_middleware(GZipMiddleware)\n\n\napp = FastAPI()\nregister(app)\n' + pyPing
  });
  const rebound = query('GET /ping');
  assert.match(rebound, /^1 app\/main\.py:8 middleware GZipMiddleware \[app; add_middleware\]$/m, rebound);
  assert.match(rebound, /^# partial: router parameter app rebound in its function body \(app\/main\.py:8\)$/m, rebound);
  // fastapi 0.79.1 / starlette 0.19.1: middleware= is outermost first; add_middleware puts the last one outermost.
  write('app/main.py', 'from fastapi import FastAPI\nfrom starlette.middleware import Middleware\n' + pyGzip + pyTrusted +
    '\napp = FastAPI(middleware=[Middleware(cls) for cls in [GZipMiddleware, TrustedHostMiddleware]])\n' + pyPing);
  assert.match(query('GET /ping'), /^1 app\/main\.py:6 middleware GZipMiddleware \[app; middleware=\]\n2 app\/main\.py:6 middleware TrustedHostMiddleware \[app; middleware=\]$/m);
  write('app/main.py', 'from fastapi import FastAPI\n' + pyGzip + pyTrusted + '\napp = FastAPI()\nfor cls in [m for m in [GZipMiddleware, TrustedHostMiddleware]]:\n' +
    '    app.add_middleware(cls)\n' + pyPing);
  assert.match(query('GET /ping'), /^1 app\/main\.py:7 middleware TrustedHostMiddleware \[app; add_middleware\]\n2 app\/main\.py:7 middleware GZipMiddleware \[app; add_middleware\]$/m);
  write('app/main.py', 'from fastapi import FastAPI\n\n\ndef create_app(mode="prod"):\n    if mode == "prod":\n        app = FastAPI()\n\n' +
    '        @app.get("/health")\n        def health():\n            return {}\n        return app\n    return FastAPI()\n\n\napp = create_app()\n');
  const factory = query('GET /health');
  assert.match(factory, /^handler app\/main\.py:9 health$/m, factory);
  notComplete(factory);
});

test('FastAPI boot evaluation fuel is per value read, and a nested module scan keeps the outer exhaustion', t => {
  // Many cheap guards in one module stay within the per-value budget.
  process.env.NEORION_PY_FUEL = '40';
  t.after(() => { delete process.env.NEORION_PY_FUEL; });
  const guards = Array.from({ length: 200 }, (_, i) => `if os.getenv("FLAG_${i}"):\n    pass\n`).join('');
  const { query } = bootProject(t, {
    'app/main.py': 'import os\nfrom fastapi import FastAPI\n' + pyGzip + '\napp = FastAPI()\n' + guards + 'if os.getenv("SERVER_ROOT_PATHS"):\n    app.add_middleware(GZipMiddleware)\n' + pyPing
  });
  const many = query('GET /ping');
  assert.doesNotMatch(many, /fuel exhausted|middleware GZipMiddleware/, many);
  assert.match(many, /^# assumes SERVER_ROOT_PATHS unset -> default None/m, many);
  // Fuel runs out in app/main.py before it imports app.b: the partial stays.
  process.env.NEORION_PY_FUEL = '2';
  const inner = bootProject(t, { 'app/b.py': pyRouter('items', '/items'),
    'app/main.py': 'import os\nfrom fastapi import FastAPI\n\nX = 1 + 2 + 3 + 4 + 5\nif X == 15:\n    pass\nfrom app.b import router\napp = FastAPI()\napp.include_router(router)\n' });
  const nested = inner.query('GET /items');
  assert.match(nested, /^# partial: Python boot evaluation fuel exhausted \(app\/main\.py:4\)$/m, nested);
  notComplete(nested);
});

test('FastAPI boot evaluator sees changes made through lazy or conditional imports and re-exported names', t => {
  const admin = 'from fastapi import FastAPI\nfrom app.config import FLAGS\nfrom app.plugin import disable\n\ndisable()\napp = FastAPI()\nif FLAGS["admin"]:\n' +
    '    @app.get("/admin")\n    def admin():\n        return {}\n' + pyPing;
  const { query, write } = bootProject(t, { 'app/config.py': 'FLAGS = {"admin": True}\n', 'app/main.py': admin,
    'app/plugin.py': 'def disable():\n    from app.config import FLAGS\n    FLAGS["admin"] = False\n' });
  // A dict changed in another module's function through an import made inside it.
  const lazy = query('GET /admin');
  assert.match(lazy, /^handler app\/main\.py:9 admin \[cond\]$/m, lazy);
  notComplete(lazy);
  // A list appended to under an import that runs only on a condition.
  write('app/alpha.py', pyRouter('alpha', '/alpha'));
  write('app/beta.py', pyRouter('beta', '/beta'));
  write('app/registry.py', 'from app.alpha import router as alpha\n\nROUTERS = [alpha]\n');
  write('app/plugin.py', 'import os\nfrom app.beta import router as beta\n\nif os.getenv("ENABLE_BETA"):\n    from app.registry import ROUTERS\n    ROUTERS.append(beta)\n');
  write('app/main.py', 'from fastapi import FastAPI\nfrom app import plugin\nfrom app.registry import ROUTERS\n\napp = FastAPI()\nfor r in ROUTERS:\n    app.include_router(r)\n');
  const loop = query('GET /alpha');
  assert.match(loop, /^# partial: FastAPI loop registration unresolved \(app\/main\.py:6\)$/m, loop);
  notComplete(loop);
  // A config parser set through a lazy import in another module.
  write('app.ini', '[web]\ngzip = true\n');
  write('app/cfg.py', 'import configparser\n\nconfig = configparser.ConfigParser()\nconfig.read("app.ini")\n');
  write('app/plugin.py', 'def override():\n    from app.cfg import config\n    config.set("web", "gzip", "false")\n');
  write('app/main.py', 'from fastapi import FastAPI\n' + pyGzip + 'from app.cfg import config\nfrom app.plugin import override\n\noverride()\napp = FastAPI()\n' +
    'if config.getboolean("web", "gzip", fallback=False):\n    app.add_middleware(GZipMiddleware)\n' + pyPing);
  const parser = query('GET /ping');
  assert.match(parser, /^1 app\/main\.py:9 middleware GZipMiddleware \[app; add_middleware\] \[cond\]$/m, parser);
  assert.doesNotMatch(parser, /# assumes \[web\]/, parser);
  // A name re-exported under another name: changes to the original binding count, by import or module attribute.
  write('app/flags.py', 'FLAGS = {"admin": True}\n\n\ndef disable():\n    FLAGS["admin"] = False\n\n\ndisable()\n');
  write('app/settings.py', 'from app.flags import FLAGS as FEATURE_FLAGS\n');
  for (const [label, source] of [['imported', 'from app.settings import FEATURE_FLAGS\n'], ['module attribute', 'from app import settings\n']]) {
    const read = label === 'imported' ? 'FEATURE_FLAGS' : 'settings.FEATURE_FLAGS';
    write('app/main.py', 'from fastapi import FastAPI\n' + source + '\napp = FastAPI()\nif ' + read + '["admin"]:\n    @app.get("/admin")\n    def admin():\n        return {}\n' + pyPing);
    const out = query('GET /admin');
    assert.match(out, /^handler app\/main\.py:7 admin \[cond\]$/m, `${label}\n${out}`);
    notComplete(out, label);
  }
  write('app/cfg.py', 'PREFIX = "/v1"\n\n\ndef bump():\n    global PREFIX\n    PREFIX = "/v2"\n\n\nbump()\n');
  write('app/settings.py', 'from app.cfg import PREFIX as API_PREFIX\n');
  write('app/main.py', 'from fastapi import FastAPI\nfrom app.settings import API_PREFIX\n\napp = FastAPI()\n\n\n@app.get(API_PREFIX + "/items")\ndef items():\n    return {}\n');
  const prefix = query('GET /v2/items');
  assert.match(prefix, /^# partial: route path unresolved \(app\/main\.py:7\)$/m, prefix);
  notComplete(prefix);
  // Control: an unchanged re-export stays exact.
  write('app/cfg.py', 'PREFIX = "/v1"\n');
  assert.match(query('GET /v1/items'), /^handler app\/main\.py:8 items\n# complete/m);
});

test('FastAPI boot evaluator refuses `name or []` over a rebound None and a section store on a config parser', t => {
  const loop = '\n\napp = FastAPI()\nfor r in (EXTRA_ROUTERS or []):\n    app.include_router(r)\n\n\n@app.get("/health")\ndef health():\n    return {}\n';
  const { query, write } = bootProject(t, { 'app/admin.py': pyRouter('admin', '/admin'),
    'app/main.py': 'from fastapi import FastAPI\nfrom app.admin import router as admin\n\nEXTRA_ROUTERS = None\n\n\ndef enable():\n    global EXTRA_ROUTERS\n    EXTRA_ROUTERS = [admin]\n\n\nenable()' + loop });
  const rebound = query('GET /health');
  assert.match(rebound, /^# partial: FastAPI loop registration unresolved \(app\/main\.py:15\)$/m, rebound);
  notComplete(rebound);
  write('app/main.py', 'from fastapi import FastAPI\n\nEXTRA_ROUTERS = None' + loop);
  assert.match(query('GET /health'), /^handler app\/main\.py:\d+ health\n# complete/m);
  // `config["web"]["gzip"] = ...` writes through the section proxy; reading an option through it does not.
  write('app.ini', '[web]\ngzip = true\n');
  const parser = body => 'import configparser\nfrom fastapi import FastAPI\n' + pyGzip + '\nconfig = configparser.ConfigParser()\nconfig.read("app.ini")\n' + body +
    'app = FastAPI()\nif config.getboolean("web", "gzip", fallback=False):\n    app.add_middleware(GZipMiddleware)\n' + pyPing;
  for (const body of ['config["web"]["gzip"] = "false"\n', 'del config["web"]["gzip"]\n', 'section = config["web"]\nsection["gzip"] = "false"\n']) {
    write('app/main.py', parser(body));
    const out = query('GET /ping');
    assert.match(out, /^1 app\/main\.py:\d+ middleware GZipMiddleware \[app; add_middleware\] \[cond\]$/m, `${body}\n${out}`);
    assert.doesNotMatch(out, /# assumes \[web\]/, body);
  }
  write('app/main.py', parser('print(config["web"]["gzip"], config["web"].getboolean("gzip"))\n'));
  assert.match(query('GET /ping'), /^# assumes \[web\] gzip=True \(app\.ini; deployed config may differ\)$/m);
});

test('FastAPI keeps an assumed early return of a taken branch, and reads None and set options through the boot evaluator', t => {
  const { query, write } = bootProject(t, {
    'app/main.py': 'import os\nfrom fastapi import FastAPI\n\nENV = "prod"\n\n\ndef register_admin(app):\n    if ENV == "prod":\n        if os.getenv("DISABLE_ADMIN") == "1":\n' +
      '            return\n    app.add_api_route("/admin", admin)\n\n\ndef admin():\n    return {}\n\n\ndef create_app():\n    app = FastAPI()\n    register_admin(app)\n    return app\n\n\napp = create_app()\n'
  });
  const early = query('GET /admin');
  assert.match(early, /^# assumes DISABLE_ADMIN unset -> default None \(app\/main\.py:9; env may override\)$/m, early);
  assert.match(early, /^# partial: env default assumed \(app\/main\.py:9\)$/m, early);
  const rebind = (name, value) => `${name} = None\n\n\ndef enable():\n    global ${name}\n    ${name} = ${value}\n\n\nenable()\n`;
  for (const [label, source, target, partial] of [
    ['middleware=None rebound', 'from fastapi import FastAPI\nfrom starlette.middleware import Middleware\n' + pyGzip + '\n' + rebind('MW', '[Middleware(GZipMiddleware)]') +
      'app = FastAPI(middleware=MW)\n' + pyPing, 'GET /ping', 'middleware list unresolved'],
    ['scopes=None rebound', 'from fastapi import FastAPI, Security\n\n' + rebind('SCOPES', '["admin"]') + '\n\ndef check():\n    return 1\n\n\napp = FastAPI()\n\n\n' +
      '@app.get("/items")\ndef items(x=Security(check, scopes=SCOPES)):\n    return {}\n', 'GET /items', 'security scopes unresolved'],
    ['methods set rebound', 'from fastapi import FastAPI\n\nMETHODS = {"GET"}\n\n\ndef change():\n    global METHODS\n    METHODS = {"POST"}\n\n\nchange()\napp = FastAPI()\n\n\n' +
      '@app.api_route("/items", methods=METHODS)\ndef items():\n    return {}\n', 'GET /items', 'route methods unresolved'],
    ['methods set added to', 'from fastapi import FastAPI\n\nMETHODS = {"GET"}\nMETHODS.add("POST")\napp = FastAPI()\n\n\n' +
      '@app.api_route("/items", methods=METHODS)\ndef items():\n    return {}\n', 'GET /items', 'route methods unresolved']]) {
    write('app/main.py', source);
    const out = query(target);
    assert.match(out, new RegExp(`^# partial: ${partial} \\(app/main\\.py:\\d+\\)$`, 'm'), `${label}\n${out}`);
    notComplete(out, label);
  }
  // Controls: a None that stays None, and a set literal, stay exact.
  write('app/main.py', 'from fastapi import FastAPI\n\nMW = None\napp = FastAPI(middleware=MW)\n\n\n@app.api_route("/items", methods={"GET", "POST"})\ndef items():\n    return {}\n');
  assert.match(query('POST /items'), /^handler app\/main\.py:\d+ items\n# complete/m);
});

test('FastAPI reports an app handed on through the callee side of a call or a router method used as a value', t => {
  const { query, write } = bootProject(t, { 'app/users.py': pyRouter('users', '/users'),
    'app/plugins.py': pyGzip + '\n\nclass Plugins:\n    def __init__(self, app):\n        self.app = app\n\n    def install(self):\n        self.app.add_middleware(GZipMiddleware)\n' });
  // Checked with stub fastapi/starlette modules: Plugins(app).install() adds GZipMiddleware.
  for (const [label, line, call] of [['unresolved library', 9, 'Tracer(app).install()'], ['project class', 9, 'Plugins(app).install()'],
    ['keyword and chained method', 9, 'Tracer(app, service="api").instrument().start()']]) {
    write('app/main.py', 'from fastapi import FastAPI\nfrom some_tracing_lib import Tracer\nfrom app.plugins import Plugins\nfrom app import users\n\n\ndef create_app():\n' +
      `    app = FastAPI()\n    ${call}\n    app.include_router(users.router)\n    return app\n\n\napp = create_app()\n`);
    const out = query('GET /users');
    assert.match(out, new RegExp(`^# partial: router passed to an unresolved call \\(app/main\\.py:${line}\\)$`, 'm'), `${label}\n${out}`);
    notComplete(out, label);
  }
  for (const [label, body, partial] of [
    ['comprehension', 'MIDDLEWARE = [GZipMiddleware]\n[app.add_middleware(m) for m in MIDDLEWARE]\n', 'router passed to an unresolved call'],
    ['functools.partial', 'add = functools.partial(app.add_middleware)\nadd(GZipMiddleware)\n', 'router method add_middleware used as a value'],
    ['lambda', 'add = lambda m: app.add_middleware(m)\nadd(GZipMiddleware)\n', 'router method add_middleware used as a value'],
    ['getattr', 'getattr(app, "add_middleware")(GZipMiddleware)\n', 'router passed to an unresolved call'],
    ['alias', 'register = app.add_middleware\nregister(GZipMiddleware)\n', 'router method add_middleware used as a value']]) {
    write('app/main.py', 'import functools\nfrom fastapi import FastAPI\n' + pyGzip + '\napp = FastAPI()\n' + body + pyPing);
    const out = query('GET /ping');
    assert.match(out, new RegExp(`^# partial: ${partial} \\(app/main\\.py:\\d+\\)$`, 'm'), `${label}\n${out}`);
    notComplete(out, label);
  }
});

test('Starlette constructor and added middleware wrap native routes without FastAPI injection', t => {
  const { query } = wasmProject(t, 'fastapi-starlette');
  const output = query('HEAD /health');
  assert.match(output, /1 .* middleware Last .*\n2 .* middleware Constructor .*\nhandler .* health/m);
  assert.doesNotMatch(output, /dependency ignored/);
  assert.match(output, /# complete: indexed backend chains/);
});

test('FastAPI indexes mounted sub-applications in route order behind the parent middleware', t => {
  // Checked against fastapi 0.79.1 / starlette 0.19.1 by calling the ASGI app with recording middleware, dependencies
  // and handlers: each answer below runs exactly these layers in this order (see the PR for the script).
  const { query } = wasmProject(t, 'fastapi-mounts');
  const parent = '1 app/main.py:13 middleware ParentTiming [app; add_middleware; def app/trace.py:16]\n' +
    '2 app/main.py:12 middleware ParentAudit [app; add_middleware; def app/trace.py:20]\n';
  const complete = '# complete: indexed backend chains';
  // Parent routes keep the parent's app dependencies; one registered before a mount wins under its path.
  assert.equal(chainOf(query('GET /health')), '# route: app/main.py:16 GET /health\n' + parent +
    '3 app/main.py:11 dependency parent_key [app; via app dependencies; def app/deps.py:4]\nhandler app/main.py:17 health\n' + complete);
  assert.equal(chainOf(query('GET /admin/api/status')), '# route: app/main.py:22 GET /admin/api/status\n' + parent +
    '3 app/main.py:11 dependency parent_key [app; via app dependencies; def app/deps.py:4]\nhandler app/main.py:23 status\n' + complete);
  // Mounted FastAPI app: its middleware and dependencies, not the parent's dependencies. The parent route registered
  // after the mount for the same path loses.
  const api = '3 app/admin_api.py:7 middleware ApiCors [app; add_middleware; def app/trace.py:24]\n';
  assert.equal(chainOf(query('GET /admin/api/users')), '# route: app/admin_api.py:12 GET /admin/api/users\n' + parent + api +
    '4 app/admin_api.py:6 dependency api_key [app; via app dependencies; def app/deps.py:8]\n' +
    '5 app/admin_api.py:9 dependency require_admin [router; via router dependencies; def app/deps.py:12]\n' +
    'handler app/admin_api.py:13 list_users\n' + complete);
  // Unmatched paths and methods under a mount are answered by the mounted app (404/405), never by later routes.
  for (const target of ['GET /admin/api/nope', 'POST /admin/api/users']) {
    assert.equal(chainOf(query(target)), '# route: app/main.py:28 * /admin/api/:path\n' + parent + api +
      'handler app/main.py:28 mount api_app\n# partial: no indexed route of the mounted application matches (app/main.py:28)');
  }
  // Mounted Starlette app with a named routes list; /admin/api (no slash) is not under the /admin/api mount.
  const admin = '3 app/admin.py:16 middleware AdminSession [app; middleware=; def app/trace.py:28]\n';
  assert.equal(chainOf(query('GET /admin/dashboard')), '# route: app/admin.py:15 GET /admin/dashboard\n' + parent + admin +
    'handler app/admin.py:10 dashboard\n' + complete);
  assert.equal(chainOf(query('GET /admin/api')), '# route: app/main.py:29 * /admin/:path\n' + parent + admin +
    'handler app/main.py:29 mount admin_app\n# partial: no indexed route of the mounted application matches (app/main.py:29)');
  // A mount inside the mounted app that is not a project app stays partial under its path only.
  const old = query('GET /admin/old/x');
  assert.equal(chainOf(old), '# route: app/admin.py:15 * /admin/old/:path\n' + parent + admin +
    'handler app/admin.py:15 mount LegacyASGI()\n# partial: mounted sub-application not indexed (app/admin.py:15)');
  // StaticFiles answers everything under its path, including its own 404.
  assert.equal(chainOf(query('GET /static/hello.txt')), '# route: app/main.py:30 * /static/:path\n' + parent +
    'handler app/main.py:30 mount StaticFiles\n' + complete);
  const legacy = query('GET /legacy/x');
  assert.equal(chainOf(legacy), '# route: app/main.py:31 * /legacy/:path\n' + parent +
    'handler app/main.py:31 mount LegacyASGI()\n# partial: mounted sub-application not indexed (app/main.py:31)');
  // The root mount answers everything no earlier route matched fully: /late registered after it loses, and POST
  // /health goes to the mounted app (404), not the parent's 405.
  assert.equal(chainOf(query('GET /me')), '# route: app/auth.py:10 GET /me\n' + parent +
    '3 app/auth.py:7 middleware AuthRateLimit [app; add_middleware; def app/trace.py:32]\n' +
    '4 app/auth.py:11 dependency current_user [param; via me.user; def app/deps.py:16]\nhandler app/auth.py:11 me\n' + complete);
  for (const target of ['GET /late', 'POST /health', 'GET /static']) {
    assert.equal(chainOf(query(target)), '# route: app/main.py:40 * /:path\n' + parent +
      '3 app/auth.py:7 middleware AuthRateLimit [app; add_middleware; def app/trace.py:32]\n' +
      'handler app/main.py:40 mount auth_app\n# partial: no indexed route of the mounted application matches (app/main.py:40)');
  }
});

test('FastAPI keeps conditional, wrapped and unresolved mounts partial under their path', t => {
  const { query, edit } = wasmProject(t, 'fastapi-mounts');
  edit('app/main.py', text => text.replace('import Depends, FastAPI', 'import Depends, FastAPI\nimport os')
    .replace('app.mount("/admin/api", api_app)', 'if os.path.exists("admin.flag"):\n    app.mount("/admin/api", api_app)')
    .replace('app.mount("/admin", admin_app)', 'app.mount("/admin", CORSMiddleware(admin_app, allow_origins=["*"]))')
    .replace('from fastapi.staticfiles', 'from starlette.middleware.cors import CORSMiddleware\nfrom fastapi.staticfiles'));
  const users = query('GET /admin/api/users');
  assert.match(users, /^handler app\/admin_api.py:13 list_users \[cond\]$/m);
  assert.match(users, /^# partial: conditional registration \(app\/main.py:\d+\)$/m);
  assert.doesNotMatch(users, /^# complete/m);
  const dashboard = query('GET /admin/dashboard');
  assert.match(dashboard, /^handler app\/main.py:\d+ mount CORSMiddleware\(admin_app, allow_origins=\["\*"\]\)$/m);
  assert.match(dashboard, /^# partial: mounted sub-application not indexed \(app\/main.py:\d+\)$/m);
  // Outside every mount path the parent routes stay complete.
  assert.match(query('GET /health'), /^# complete: indexed backend chains$/m);
  // A mount path that cannot be read only matches under its own unknown prefix: /health, registered before it, still
  // answers completely; /me, a resolved route behind it, still answers but is partial, naming the mount, and so does
  // the resolved root mount for /late.
  edit('app/main.py', text => text.replace('app.mount("/legacy", LegacyASGI())', 'app.mount(os.environ["LEGACY"], LegacyASGI())'));
  assert.match(query('GET /health'), /^# complete: indexed backend chains$/m);
  const me = query('GET /me');
  assert.doesNotMatch(me, /^# complete|ambiguous/m, me);
  assert.match(me, /^handler app\/auth.py:11 me$/m, me);
  assert.match(me, /^# partial: mount LegacyASGI\(\) with unresolved path \/<\?> registered earlier may match \(app\/main.py:\d+\)$/m, me);
  const late = query('GET /late');
  assert.match(late, /^handler app\/main.py:\d+ mount auth_app$/m, late);
  assert.match(late, /^# partial: mount LegacyASGI\(\) with unresolved path \/<\?> registered earlier may match \(app\/main.py:\d+\)$/m, late);
});

test('FastAPI resolves f-string paths so mounts keep their literal suffix', t => {
  const { query, edit } = wasmProject(t, 'fastapi-fstring-paths');
  const note = '# assumes default config.api_prefix="" (app/main.py:12; env may override)';
  const complete = '# complete: indexed backend chains';
  // prefix=config.api_prefix rests on the assumed settings default: partial.
  const assumed = '# partial: settings default assumed (app/main.py:12)';
  // f"{config.api_prefix}/static" keeps its literal suffix, so the StaticFiles mount registered first only answers
  // under some .../static and the routes stay unambiguous. Inside an f-string the settings default is not assumed
  // (an env override would move the whole path): those answers are partial.
  const me = query('GET /users/me');
  assert.equal(chainOf(me), '# route: app/main.py:22 GET /users/me\nhandler app/main.py:23 me\n' + assumed);
  assert.match(me, new RegExp('^' + note.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'm'));
  const css = query('GET /static/x.css');
  assert.equal(chainOf(css), '# route: app/main.py:17 * /<?>/static/:path\nhandler app/main.py:17 mount StaticFiles\n' +
    '# partial: mount path unresolved (app/main.py:17)');
  // f"/api/{VERSION}" with a module constant.
  assert.equal(chainOf(query('GET /api/v1/items')), '# route: app/main.py:27 GET /api/v1/items\nhandler app/main.py:28 list_items\n' + complete);
  // An unresolved interpolation that forms whole segments keeps the literal suffix: only requests under some
  // .../static are the mount's, and those answers stay partial.
  edit('app/main.py', text => text.replace('f"{config.api_prefix}/static"', 'f"{os.environ[\'P\']}/static"'));
  for (const target of ['GET /static/x.css', 'GET /assets/static/x.css']) {
    assert.equal(chainOf(query(target)), '# route: app/main.py:17 * /<?>/static/:path\nhandler app/main.py:17 mount StaticFiles\n' +
      '# partial: mount path unresolved (app/main.py:17)', target);
  }
  assert.equal(chainOf(query('GET /users/me')), '# route: app/main.py:22 GET /users/me\nhandler app/main.py:23 me\n' + assumed);
  // Inside a segment the unknown value may change any path: the whole mount path stays unknown, as before. It never
  // beats a resolved route, which answers partial, naming the earlier mount.
  edit('app/main.py', text => text.replace('f"{os.environ[\'P\']}/static"', 'f"/api{os.environ[\'P\']}"'));
  assert.equal(chainOf(query('GET /users/me')), '# route: app/main.py:22 GET /users/me\n' +
    '# partial: mount StaticFiles with unresolved path /<?> registered earlier may match (app/main.py:17)\nhandler app/main.py:23 me\n' + assumed);
  assert.equal(chainOf(query('GET /nothing')), '# route: app/main.py:17 * /<?>/:path\nhandler app/main.py:17 mount StaticFiles\n' +
    '# partial: mount path unresolved (app/main.py:17)');
});

test('FastAPI keeps settings-gated and unresolved mounts from shadowing resolved routes', t => {
  // A create_app-style factory: register_metrics(app) mounts an ASGI app at settings.METRICS_PATH and is only called
  // under `if settings.METRICS_ENABLE:` (False by default). Starlette's Mount matches only under its own prefix and
  // routes are tried in registration order (starlette routing.py Router.__call__ / Mount.matches).
  const { cwd, query, edit } = wasmProject(t, 'fastapi-settings-mount');
  const complete = /^# complete: indexed backend chains$/m;
  const gate = '# partial: mount metrics_app (app/core/server.py:19) behind settings.METRICS_ENABLE, off at the default config (app/core/server.py:25)';
  // Field(default=...) defaults resolve router prefixes: /users/me is registered before /users/{pk}, so it answers.
  // The metrics mount registered before it is off at the default config, but the environment may turn it on and set
  // METRICS_PATH to /api/v1: the answer stays partial, naming the mount.
  const me = query('GET /api/v1/users/me');
  golden('fastapi-settings-mount', me);
  assert.match(me, /^# partial: mount path from settings\.METRICS_PATH may be overridden by environment \(app\/core\/server\.py:19\)$/m);
  assert.match(me, /^# assumes default settings\.USERS_PREFIX="\/users" \(app\/core\/config\.py:10; env may override\)$/m);
  assert.match(query('GET /api/v1/users/3'), /^handler app\/api\/v1\/users\.py:15 read_user$/m);
  // The gated mount does not exist at the default config: nothing answers under it, and the gate is named.
  const metrics = query('GET /metrics/');
  assert.match(metrics, /: 0 results/);
  assert.ok(metrics.split('\n').includes(gate), metrics);
  assert.doesNotMatch(metrics, complete);
  // Registered first in app.routes order, an unresolved mount path never beats or ties a resolved route: the route
  // answers, partial, naming the mount. Requests no resolved route matches still go to the mount.
  edit('app/core/server.py', text => text.replace('from fastapi import FastAPI', 'import os\n\nfrom fastapi import FastAPI')
    .replace('app.mount(settings.METRICS_PATH, metrics_app)', 'app.mount(os.environ["METRICS_PATH"], metrics_app)')
    .replace('    if settings.METRICS_ENABLE:\n        register_metrics(app)\n', '    register_metrics(app)\n'));
  const shadowed = query('GET /api/v1/users/me');
  assert.equal(chainOf(shadowed), '# route: app/api/v1/users.py:9 GET /api/v1/users/me\n' +
    '# partial: settings default assumed (app/core/config.py:10)\n' +
    '# partial: mount metrics_app with unresolved path /<?> registered earlier may match (app/core/server.py:21)\n' +
    '1 app/core/server.py:12 middleware CORSMiddleware(allow_origins=settings.CORS_ORIGINS) [app; add_middleware]\n' +
    '2 app/api/v1/users.py:10 dependency current_user [param; via read_me.user; def app/core/deps.py:1]\n' +
    'handler app/api/v1/users.py:10 read_me\n' +
    '# partial: settings default assumed (app/core/config.py:9)');
  assert.doesNotMatch(shadowed, /ambiguous/);
  assert.match(query('GET /nope'), /^handler app\/core\/server\.py:21 mount metrics_app$/m);
  // Registered after the routes, it cannot take their requests.
  edit('app/core/server.py', text => text.replace('    register_metrics(app)\n    register_router(app)\n',
    '    register_router(app)\n    register_metrics(app)\n'));
  // Only the assumed settings prefixes keep it partial.
  const after = query('GET /api/v1/users/me');
  assert.deepEqual([...new Set(after.match(/^# (?:partial|complete).*$/gm).map(line => line.replace(/ \(.*$/, '')))], ['# partial: settings default assumed'], after);
  // `if not settings.METRICS_ENABLE: return` inside the helper is the same gate.
  edit('app/core/server.py', text => text.replace('app.mount(os.environ["METRICS_PATH"], metrics_app)', 'app.mount(settings.METRICS_PATH, metrics_app)')
    .replace('    metrics_app = make_asgi_app()\n', '    if not settings.METRICS_ENABLE:\n        return\n    metrics_app = make_asgi_app()\n'));
  const early = query('GET /metrics/x');
  assert.match(early, /: 0 results/);
  assert.match(early, /^# partial: mount metrics_app \(app\/core\/server\.py:\d+\) behind settings\.METRICS_ENABLE, off at the default config \(app\/core\/server\.py:20\)$/m);
  // An env file may turn the flag on.
  fs.writeFileSync(path.join(cwd, '.env'), 'METRICS_ENABLE=true\n');
  assert.match(query('GET /metrics/x'), /off at the default config; env may override \(app\/core\/server\.py:20\)$/m);
  fs.rmSync(path.join(cwd, '.env'));
  // On by default (Field(default=True)) drops [cond] while recording the default assumption; without a default it stays conditional.
  for (const [declared, cond] of [['METRICS_ENABLE: bool = Field(default=True)', false], ['METRICS_ENABLE: bool', true]]) {
    edit('app/core/config.py', text => text.replace(/METRICS_ENABLE: bool.*/, declared));
    const on = query('GET /metrics/x');
    assert.match(on, /^# route: app\/core\/server\.py:\d+ \* \/metrics\/:path$/m, declared);
    assert.match(on, cond ? /^handler app\/core\/server\.py:\d+ mount metrics_app \[cond\]$/m : /^handler app\/core\/server\.py:\d+ mount metrics_app$/m, declared);
    assert.match(on, cond ? /^# partial: conditional registration /m : /^# partial: settings default assumed /m, declared);
    if (!cond) assert.match(on, /^# assumes default settings\.METRICS_ENABLE=True /m, declared);
    // The mount at /metrics cannot take it; users' /{pk} under another USERS_PREFIX (env) can.
    const items = query('GET /api/v1/items');
    assert.doesNotMatch(items, /METRICS/, items);
    assert.ok(items.split('\n').includes('# partial: prefix from settings.USERS_PREFIX may be overridden by environment (app/api/v1/users.py:6)'), items);
  }
  // Same router, /users/{pk} registered before /users/me: Starlette takes the first match.
  edit('app/api/v1/users.py', text => text.replace('@router.get("/me")', '@router.get("/{pk}")\ndef read_user_first(pk: int):\n    return {"id": pk}\n\n\n@router.get("/me")'));
  const first = query('GET /api/v1/users/me');
  assert.match(first, /^handler app\/api\/v1\/users\.py:10 read_user_first$/m);
  assert.doesNotMatch(first, /ambiguous/);
});

test('FastAPI keeps answers after a mount at a settings default partial, since env may move the mount', t => {
  // fastapi 0.79.1: app.mount(Settings().admin_prefix, admin) with admin_prefix = Field(default="/internal"), registered
  // before GET /ops/health; the Dockerfile sets ADMIN_PREFIX=/ops. BaseSettings reads every field from the environment,
  // so at runtime the mount is at /ops and the admin app (require_admin) answers GET /ops/health.
  const { cwd, query, edit } = wasmProject(t, 'fastapi-settings-mount-env');
  // The Dockerfile ENV sets the field: the evaluator does not take the class default, so the mount path is unknown.
  const set = query('GET /ops/health');
  assert.match(set, /^handler app\/main\.py:11 ops_health\n# partial: mount admin with unresolved path \/<\?> registered earlier may match \(app\/main\.py:7\)$/m, set);
  const setInternal = query('GET /internal/health');
  assert.doesNotMatch(setInternal, /assumes default/, setInternal);
  notComplete(setInternal);
  // Without it the default is assumed, and env may still move the mount.
  edit('Dockerfile', text => text.replace('ENV ADMIN_PREFIX=/ops\n', ''));
  const moved = '# partial: mount path from Settings().admin_prefix may be overridden by environment (app/main.py:7)';
  const ops = query('GET /ops/health');
  assert.match(ops, /^handler app\/main\.py:11 ops_health$/m, ops);
  assert.ok(ops.split('\n').includes(moved), ops);
  assert.doesNotMatch(ops, /^# complete/m, ops);
  // Under the default path the mounted app answers, assuming the default as before.
  const internal = query('GET /internal/health');
  assert.match(internal, /^handler app\/admin\.py:12 admin_health$/m, internal);
  assert.match(internal, /^# assumes default Settings\(\)\.admin_prefix="\/internal" \(app\/config\.py:5; env may override\)$/m, internal);
  // A class attribute default is the same, and so is a mount behind a settings flag that is off by default.
  edit('app/config.py', text => text.replace('Field(default="/internal")', '"/internal"'));
  assert.ok(query('GET /ops/health').split('\n').includes(moved));
  edit('app/config.py', text => text.replace('"/internal"', '"/internal"\n    admin_enabled: bool = False'));
  edit('app/main.py', text => text.replace('app.mount(Settings().admin_prefix, admin)', 'if Settings().admin_enabled:\n    app.mount("/ops", admin)'));
  const gated = query('GET /ops/health');
  assert.match(gated, /^handler app\/main\.py:12 ops_health$/m, gated);
  assert.match(gated, /^# partial: mount admin \(app\/main\.py:8\) behind Settings\(\)\.admin_enabled, off at the default config \(app\/main\.py:7\)$/m, gated);
  assert.doesNotMatch(gated, /^# complete/m, gated);
  // Registered after the route, the mount cannot take its request.
  edit('app/main.py', text => text.replace('if Settings().admin_enabled:\n    app.mount("/ops", admin)\n', '') + 'app.mount(Settings().admin_prefix, admin)\n');
  assert.match(query('GET /ops/health'), /^# complete: indexed backend chains$/m);
  // Two entry points and no launch target: an unresolved mount in one app still answers there, so the request stays
  // ambiguous between the apps rather than going to the other app's resolved route.
  fs.rmSync(path.join(cwd, 'Dockerfile'));
  fs.writeFileSync(path.join(cwd, 'app/other.py'), 'import os\n\nfrom fastapi import FastAPI\n\nfrom app.admin import admin\n\n' +
    'app = FastAPI()\napp.mount(os.environ["ADMIN_PREFIX"], admin)\n');
  const both = query('GET /ops/health');
  assert.match(both, /ambiguous|^route .* \(app app\/other\.py:\d+\)$/m, both);
  assert.doesNotMatch(both, /^handler /m, both);
});

test('FastAPI keeps answers after routes under a settings-default prefix partial, since env may move the prefix', t => {
  // fastapi 0.79.1: a router with GET /health (require_user) included with prefix=settings.API_V1_STR, where
  // API_V1_STR = Field(default="/api/v1"), before GET /api/health on the app; the Dockerfile sets API_V1_STR=/api.
  // BaseSettings reads every field from the environment, so at runtime the router route answers GET /api/health.
  const { cwd, query, edit } = wasmProject(t, 'fastapi-settings-mount-env');
  fs.writeFileSync(path.join(cwd, 'Dockerfile'), fs.readFileSync(path.join(cwd, 'Dockerfile'), 'utf8').replace('ENV ADMIN_PREFIX=/ops', 'ENV API_V1_STR=/api'));
  edit('app/config.py', text => text + '    API_V1_STR: str = Field(default="/api/v1")\n');
  fs.writeFileSync(path.join(cwd, 'app/api.py'), 'from fastapi import APIRouter, Depends\n\n\ndef require_user():\n    return True\n\n\n' +
    'router = APIRouter()\n\n\n@router.get("/health", dependencies=[Depends(require_user)])\ndef api_health():\n    return {"ok": True}\n');
  fs.writeFileSync(path.join(cwd, 'app/main.py'), 'from fastapi import FastAPI\n\nfrom app.api import router\nfrom app.config import Settings\n\n' +
    'settings = Settings()\napp = FastAPI()\napp.include_router(router, prefix=settings.API_V1_STR)\n\n\n' +
    '@app.get("/api/health")\ndef later_health():\n    return {"ok": True}\n');
  // The Dockerfile ENV sets the field: the prefix is unknown, not the class default.
  const set = query('GET /api/health');
  assert.match(set, /^# partial: chosen over 1 route matched through an unresolved path \(app\/api\.py:11\)$/m, set);
  assert.doesNotMatch(set, /assumes default/, set);
  notComplete(set);
  // Without it the default is assumed, and env may still move the prefix.
  edit('Dockerfile', text => text.replace('ENV API_V1_STR=/api\n', ''));
  const moved = '# partial: prefix from settings.API_V1_STR may be overridden by environment (app/main.py:8)';
  const later = query('GET /api/health');
  assert.match(later, /^handler app\/main\.py:12 later_health$/m, later);
  assert.ok(later.split('\n').includes(moved), later);
  assert.doesNotMatch(later, /^# complete/m, later);
  // The routes under the prefix themselves still assume the default.
  assert.match(query('GET /api/v1/health'), /^handler app\/api\.py:12 api_health$/m);
  // A class attribute default, and an APIRouter(prefix=...) at a settings default, are the same.
  edit('app/config.py', text => text.replace('Field(default="/api/v1")', '"/api/v1"'));
  assert.ok(query('GET /api/health').split('\n').includes(moved));
  edit('app/api.py', text => text.replace('from fastapi import', 'from app.config import Settings\nfrom fastapi import')
    .replace('router = APIRouter()', 'router = APIRouter(prefix=Settings().API_V1_STR)'));
  edit('app/main.py', text => text.replace('app.include_router(router, prefix=settings.API_V1_STR)', 'app.include_router(router)'));
  const constructed = query('GET /api/health');
  assert.match(constructed, /^# partial: prefix from Settings\(\)\.API_V1_STR may be overridden by environment \(app\/api\.py:9\)$/m, constructed);
  assert.doesNotMatch(constructed, /^# complete/m, constructed);
  // A router route with another method cannot take the request.
  edit('app/main.py', text => text.replace('@app.get("/api/health")', '@app.post("/api/health")'));
  assert.match(query('POST /api/health'), /^# complete: indexed backend chains$/m);
});

test('FastAPI does not assume a settings default that the settings constructor overrides', t => {
  // Settings(api_prefix="/v2") (or a factory returning it) replaces the class default, so f"{config.api_prefix}/static"
  // and prefix=config.api_prefix are unknown, not "/static" and "".
  const { query, edit } = wasmProject(t, 'fastapi-fstring-paths');
  const complete = /^# complete/m;
  edit('app/main.py', text => text.replace('config = Settings()', 'config = Settings(api_prefix="/v2")'));
  for (const target of ['GET /users/me', 'GET /static/x.css', 'GET /v2/static/x.css', 'GET /v2/users/me']) {
    const out = query(target);
    assert.doesNotMatch(out, complete, target);
    assert.doesNotMatch(out, /assumes default config\.api_prefix/, target);
  }
  edit('app/main.py', text => text.replace('config = Settings(api_prefix="/v2")',
    'def get_settings() -> Settings:\n    return Settings(api_prefix="/v2")\n\n\nconfig = get_settings()'));
  for (const target of ['GET /users/me', 'GET /static/x.css']) assert.doesNotMatch(query(target), complete, target);
  edit('app/main.py', text => text.replace('return Settings(api_prefix="/v2")', 'return Settings()'));
  assert.match(query('GET /users/me'), /^# partial: settings default assumed \(app\/main\.py:12\)$/m);
  assert.match(query('GET /users/me'), /^# assumes default config\.api_prefix=""/m);
});

test('FastAPI reads a settings default through a class picked from a literal mapping', t => {
  // An lru_cache'd factory annotated -> AppSettings returns environments[app_env]() with no field values: every class
  // the mapping holds inherits api_prefix from AppSettings, so its default holds (each env file may still override).
  const { query, edit } = wasmProject(t, 'fastapi-settings-environments');
  const me = query('GET /api/users/me');
  assert.match(me, /^# route: app\/main\.py:9 GET \/api\/users\/me$/m);
  assert.match(me, /^# assumes default settings\.api_prefix="\/api" \(app\/core\/settings\/app\.py:6; env may override\)$/m);
  assert.match(me, /^# partial: settings prefix may be overridden by env file \(dev\.env:1\)$/m);
  // A picked class built with an argument (a per-profile `_env_file=`) is not read: the prefix stays unknown.
  edit('app/core/config.py', text => text.replace('    return config()', '    return config(_env_file=f".env.{app_env}")'));
  assert.match(query('GET /api/users/me'), /^# partial: prefix unresolved \(app\/main\.py:16\)$/m);
  edit('app/core/config.py', text => text.replace('    return config(_env_file=f".env.{app_env}")', '    return config()'));
  // One candidate redefining the field (or a validator that may set it) leaves the prefix unknown, as before.
  const unresolved = /^# partial: prefix unresolved \(app\/main\.py:16\)$/m;
  const file = 'app/core/settings/environments.py';
  edit(file, text => text.replace('class ProdAppSettings(AppSettings):\n    pass', 'class ProdAppSettings(AppSettings):\n    api_prefix: str = "/v2"'));
  const redefined = query('GET /api/users/me');
  assert.match(redefined, unresolved);
  assert.doesNotMatch(redefined, /assumes default/);
  edit(file, text => text.replace('    api_prefix: str = "/v2"', '    @validator("api_prefix")\n    def prefix(cls, value):\n        return "/v2"'));
  assert.match(query('GET /api/users/me'), unresolved);
  // A fallback `return AppSettings()` ("/api") is a candidate too: mapped classes agreeing on "/v2" do not settle it.
  edit(file, text => text.replace('    @validator("api_prefix")\n    def prefix(cls, value):\n        return "/v2"', '    api_prefix: str = "/v2"'));
  edit('app/core/config.py', text => text
    .replace('    AppEnvTypes.dev: DevAppSettings,\n', '').replace('    AppEnvTypes.test: TestAppSettings,\n', '')
    .replace('    config = environments[app_env]\n    return config()',
      '    if app_env in environments:\n        return environments[app_env]()\n    return AppSettings()'));
  edit('app/core/settings/base.py', text => text.replace('\n    class Config:\n        env_file = ".env"\n', ''));
  for (const target of ['GET /api/users/me', 'GET /v2/users/me']) {
    const out = query(target);
    assert.match(out, unresolved, target);
    assert.doesNotMatch(out, /^# complete/m, target);
  }
});

test('FastAPI built-in docs routes keep requests to their paths partial', t => {
  // Checked against fastapi 0.79.1 / starlette 0.19.1 by calling the ASGI app: FastAPI.__init__ adds the docs routes
  // (setup()) before any decorated route, so GET /portal/docs, /api-docs and /redoc are answered by the docs pages
  // without require_user or visitor; /portal/about and /docs (docs_url moved, then None) reach the user routes.
  const { query, edit } = wasmProject(t, 'fastapi-docs');
  const docs = '# partial: FastAPI built-in docs route may answer this path';
  const complete = '# complete: indexed backend chains';
  const portalPage = '# route: app/portal.py:10 GET /portal/:page\n' +
    '1 app/portal.py:10 dependency require_user [route; via route dependencies; def app/portal.py:6]\nhandler app/portal.py:11 portal_page\n';
  assert.equal(chainOf(query('GET /portal/docs')), portalPage + docs + ' (app/portal.py:3)');
  assert.equal(chainOf(query('GET /portal/about')), portalPage + complete);
  const slug = '# route: app/main.py:12 GET /:slug\n' +
    '1 app/main.py:12 dependency visitor [route; via route dependencies; def app/main.py:8]\nhandler app/main.py:13 page\n';
  for (const target of ['GET /api-docs', 'HEAD /openapi.json', 'GET /redoc']) {
    assert.match(query(target), new RegExp(`^${docs} \\(app/main.py:5\\)$`, 'm'), target);
  }
  assert.equal(chainOf(query('GET /docs')), slug + complete);
  assert.equal(chainOf(query('GET /api-docs')), slug + docs + ' (app/main.py:5)');
  assert.doesNotMatch(query('POST /portal/docs'), new RegExp(docs));
  edit('app/main.py', text => text.replace('docs_url="/api-docs"', 'docs_url=None'));
  assert.equal(chainOf(query('GET /docs')), slug + complete);
  assert.equal(chainOf(query('GET /api-docs')), slug + complete);
  assert.match(query('GET /redoc'), new RegExp(`^${docs}`, 'm'));
  // A docs path that cannot be read may be any path of the app, including one under the mount registered after it.
  edit('app/main.py', text => text.replace('docs_url=None', 'docs_url=__import__("os").environ["DOCS"]'));
  assert.equal(chainOf(query('GET /about')), slug + docs + ' (app/main.py:5)');
  assert.equal(chainOf(query('GET /portal/about')), portalPage + docs + ' (app/main.py:5)');
});

test('FastAPI keeps answers partial when a mounted app may also be served on its own', t => {
  // `uvicorn service:app` (e.g. from a Dockerfile) serves the mounted app directly; without a launch target in the
  // code, neither app is known to be the served one, so the answers stay partial as for any two applications.
  const { query, edit } = wasmProject(t, 'fastapi-mount-standalone');
  // Both apps answer GET /health with their own route: the answer lists both instead of picking one.
  assert.match(query('GET /health'), /^# ambiguous wrappers GET \/health/m);
  assert.match(query('GET /health'), /^route gateway\.py:\d+ GET \/health \(app gateway\.py:\d+\)$/m);
  assert.match(query('GET /health'), /^route service\.py:\d+ GET \/health \(app service\.py:\d+\)$/m);
  assert.doesNotMatch(query('GET /health'), /^# complete/m);
  assert.doesNotMatch(query('GET /internal/health'), /^# complete/m);
  edit('gateway.py', text => text + '\nimport uvicorn\n\nif __name__ == "__main__":\n    uvicorn.run(gateway)\n');
  assert.match(query('GET /internal/health'), /^# complete: indexed backend chains$/m);
  assert.match(query('GET /internal/health'), /GZipMiddleware/);
});

test('FastAPI reads the served app from launch files outside Python', t => {
  // A gateway mounts dashboard ('/admin') and auth ('/') apps; only the Dockerfile says which app uvicorn serves.
  const { cwd, query, edit } = wasmProject(t, 'fastapi-launch');
  const write = (file, content) => fs.writeFileSync(path.join(cwd, file), content);
  const remove = file => fs.rmSync(path.join(cwd, file));
  const gateway = output => {
    assert.match(output, /^# route: pkg\/dashboard\.py:\d+ GET \/admin\/$/m);
    assert.match(output, /^1 pkg\/(?:app|factory)\.py:\d+ middleware (?:GZipMiddleware|CORSMiddleware)/m);
    assert.match(output, /^2 pkg\/dashboard\.py:\d+ dependency current_admin /m);
    assert.match(output, /^handler pkg\/dashboard\.py:\d+ index$/m);
    assert.match(output, /^# complete: indexed backend chains$/m);
  };
  const unresolved = output => {
    assert.doesNotMatch(output, /^# complete/m);
    assert.doesNotMatch(output, /^handler pkg\/auth\.py/m);
    assert.match(output, /^# ambiguous wrappers GET \/admin\//m);
    assert.match(output, /^route pkg\/auth\.py:\d+ GET \/:tenant_slug\/ \(app pkg\/auth\.py:\d+\)$/m);
    assert.match(output, /^route pkg\/dashboard\.py:\d+ GET \/admin\/ \(app pkg\/app\.py:\d+\)$/m);
  };
  let output = query('GET /admin/');
  gateway(output);
  assert.match(output, /^# launch target: Dockerfile:5 uvicorn pkg\.app:app$/m);
  assert.match(output, /GZipMiddleware/);
  // A request only the auth app answers keeps its route through the gateway's '/' mount.
  assert.match(query('GET /acme/'), /^handler pkg\/auth\.py:\d+ tenant_home$/m);

  // Without the Dockerfile every app is a candidate: GET /admin/ is never the standalone auth route alone.
  remove('Dockerfile');
  unresolved(query('GET /admin/'));
  // The same auth route answers through the gateway (behind GZipMiddleware) and standalone: two different chains.
  output = query('GET /acme/');
  assert.match(output, /^route pkg\/auth\.py:\d+ GET \/:tenant_slug\/ \(app pkg\/app\.py:\d+\)$/m);
  assert.match(output, /^route pkg\/auth\.py:\d+ GET \/:tenant_slug\/ \(app pkg\/auth\.py:\d+\)$/m);

  // Launch files that disagree, or a target read from a variable, leave the served app unknown.
  write('Dockerfile', 'FROM python:3.11-slim\nCMD ["uvicorn", "pkg.app:app", "--host", "0.0.0.0"]\n');
  write('Procfile', 'web: uvicorn pkg.auth:auth_app --port $PORT\n');
  output = query('GET /admin/');
  unresolved(output);
  assert.match(output, /^# partial: uvicorn target unresolved or conflicting \(Procfile:1\)$/m);
  write('Procfile', 'web: uvicorn $APP_MODULE --port $PORT\n');
  unresolved(query('GET /admin/'));
  // Install lines and dependency lists naming the servers are not launches.
  write('Procfile', 'release: pip install uvicorn gunicorn\n');
  write('pyproject.toml', fs.readFileSync(path.join(cwd, 'pyproject.toml'), 'utf8') + '\n[tool.poetry.dependencies]\nuvicorn = "^0.20"\n');
  gateway(query('GET /admin/'));

  // gunicorn with a uvicorn worker agrees with the Dockerfile; without one (config-file worker) it is not followed.
  write('Procfile', 'web: gunicorn -w 4 -k uvicorn.workers.UvicornWorker --bind 0.0.0.0:$PORT pkg.app:app\n');
  output = query('GET /admin/');
  gateway(output);
  assert.match(output, /^# launch target: Procfile:1 gunicorn pkg\.app:app$/m);
  write('Procfile', 'web: gunicorn -c gunicorn.conf.py pkg.app:app\n');
  unresolved(query('GET /admin/'));
  remove('Procfile');

  // uvicorn --factory and gunicorn's call form evaluate a project factory nobody calls in code.
  write('pkg/factory.py', `from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from pkg.auth import auth_app
from pkg.dashboard import dashboard_app


def create_app():
    application = FastAPI()
    application.add_middleware(CORSMiddleware, allow_origins=["*"])
    application.mount("/admin", dashboard_app)
    application.mount("/", auth_app)
    return application
`);
  write('Dockerfile', 'FROM python:3.11-slim\nCMD ["uvicorn", "pkg.factory:create_app", "--factory", "--port", "80"]\n');
  output = query('GET /admin/');
  gateway(output);
  assert.match(output, /^1 pkg\/factory\.py:\d+ middleware CORSMiddleware/m);
  assert.doesNotMatch(output, /GZipMiddleware/);
  assert.match(output, /^# launch target: Dockerfile:2 uvicorn pkg\.factory:create_app --factory$/m);
  write('Dockerfile', 'FROM python:3.11-slim\nCMD gunicorn -k uvicorn.workers.UvicornWorker "pkg.factory:create_app()"\n');
  assert.match(query('GET /admin/'), /^1 pkg\/factory\.py:\d+ middleware CORSMiddleware/m);
  // Without --factory uvicorn would serve the function itself.
  write('Dockerfile', 'FROM python:3.11-slim\nCMD ["uvicorn", "pkg.factory:create_app"]\n');
  assert.doesNotMatch(query('GET /admin/'), /^# complete/m);

  // fastapi run: an explicit path, `[tool.fastapi] entrypoint`, or (fastapi-cli 0.0.34) main.py/app.py/... discovery.
  write('Dockerfile', 'FROM python:3.11-slim\nCMD ["fastapi", "run", "pkg/app.py", "--port", "80"]\n');
  output = query('GET /admin/');
  gateway(output);
  assert.match(output, /^# launch target: Dockerfile:2 fastapi run pkg\/app\.py$/m);
  write('Dockerfile', 'FROM python:3.11-slim\nCMD ["fastapi", "run"]\n');
  unresolved(query('GET /admin/'));
  write('pyproject.toml', fs.readFileSync(path.join(cwd, 'pyproject.toml'), 'utf8') + '\n[tool.fastapi]\nentrypoint = "pkg.app:app"\n');
  output = query('GET /admin/');
  gateway(output);
  assert.match(output, /^# launch target: Dockerfile:2 fastapi run \(pyproject\.toml \[tool\.fastapi\] entrypoint pkg\.app:app\)$/m);
  // A launch in code must agree with the launch files.
  edit('pkg/auth.py', text => 'import uvicorn\n' + text + '\nif __name__ == "__main__":\n    uvicorn.run(auth_app)\n');
  unresolved(query('GET /admin/'));
});

test('FastAPI leaves a launch target unresolved when its working directory may hold another module', t => {
  const { cwd, query } = wasmProject(t, 'fastapi-launch');
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
  };
  const remove = file => fs.rmSync(path.join(cwd, file));
  const health = context => `from fastapi import Depends, FastAPI


def ${context}():
    return None


app = FastAPI()


@app.get("/health", dependencies=[Depends(${context})])
def health():
    return {}
`;
  // The image copies services/api/ into its WORKDIR, so `main:app` is services/api/main.py, not the root main.py.
  write('main.py', health('dev_context'));
  write('services/api/main.py', health('production_context'));
  write('Dockerfile', 'FROM python:3.11-slim\nWORKDIR /app\nCOPY services/api/ .\nCMD ["uvicorn", "main:app", "--host", "0.0.0.0"]\n');
  let output = query('GET /health');
  assert.doesNotMatch(output, /^# complete/m);
  assert.doesNotMatch(output, /^# launch target:/m);
  // Copying the whole context into the WORKDIR runs from the root, but another main.py may still be the one served.
  write('Dockerfile', 'FROM python:3.11-slim\nWORKDIR /app\nCOPY . .\nCMD ["uvicorn", "main:app", "--host", "0.0.0.0"]\n');
  assert.doesNotMatch(query('GET /health'), /^# complete/m);
  // With a single main.py in the project the directory change does not matter.
  write('Dockerfile', 'FROM python:3.11-slim\nWORKDIR /app\nCOPY services/api/ .\nCMD ["uvicorn", "main:app", "--host", "0.0.0.0"]\n');
  remove('main.py');
  output = query('GET /health');
  assert.match(output, /dependency production_context/);
  assert.match(output, /^# launch target: Dockerfile:4 uvicorn main:app$/m);
  assert.match(output, /^# complete: indexed backend chains$/m);

  // `cd api && uvicorn main:app` serves api/main.py.
  remove('Dockerfile');
  remove('services/api/main.py');
  write('main.py', health('dev_context'));
  write('api/main.py', health('production_context'));
  write('Makefile', 'run:\n\tcd api && uvicorn main:app --reload\n');
  output = query('GET /health');
  assert.doesNotMatch(output, /^# complete/m);
});

test('FastAPI counts a compose command block list as an unknown launch', t => {
  // compose `command:` overrides the image CMD; a block list or block scalar is not read, so it cannot confirm or
  // contradict the Dockerfile target: every app stays a candidate.
  const { cwd, query } = wasmProject(t, 'fastapi-launch');
  const write = (file, content) => fs.writeFileSync(path.join(cwd, file), content);
  assert.match(query('GET /admin/'), /^# complete: indexed backend chains$/m);
  write('compose.yaml', 'services:\n  api:\n    build: .\n    command:\n      - uvicorn\n      - "pkg.auth:app"\n');
  let output = query('GET /admin/');
  assert.doesNotMatch(output, /^# complete/m);
  assert.match(output, /uvicorn target unresolved or conflicting \(compose\.yaml:4\)/);
  write('compose.yaml', 'services:\n  api:\n    build: .\n    entrypoint: >\n      uvicorn pkg.auth:app\n');
  assert.doesNotMatch(query('GET /admin/'), /^# complete/m);
  write('compose.yaml', 'services:\n  api:\n    build: .\n    command: uvicorn pkg.app:app --port 80\n');
  assert.match(query('GET /admin/'), /^# complete: indexed backend chains$/m);
});

test('FastAPI reads launchers only at command position', t => {
  const { cwd, query } = wasmProject(t, 'fastapi-launch');
  const write = (file, content) => fs.writeFileSync(path.join(cwd, file), content);
  fs.rmSync(path.join(cwd, 'Dockerfile'));
  // A launcher named inside another command's argument is not a launch: every app stays a candidate.
  write('run.sh', '#!/bin/sh\nlogger "uvicorn pkg.app:app"\necho uvicorn pkg.app:app\n');
  let output = query('GET /admin/');
  assert.doesNotMatch(output, /^# complete/m);
  assert.doesNotMatch(output, /^# launch target:/m);
  write('run.sh', '#!/bin/sh\nset -e\nlogger "starting" && exec uvicorn pkg.app:app --port 80\n');
  output = query('GET /admin/');
  assert.match(output, /^# launch target: run\.sh:3 uvicorn pkg\.app:app$/m);
  assert.match(output, /^# complete: indexed backend chains$/m);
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

test('FastAPI follows router factories, APIRouter subclasses and route classes', t => {
  // Checked against fastapi 0.79.1 / starlette 0.19.1: app.routes after import lists each factory call as its own
  // TimedRoute routes with the guard passed at that call, and StaffRouter routes as AuditedRoute with require_staff
  // before the route dependencies; a recorded request runs the middleware, then the route class get_route_handler
  // wrappers (most derived first), then the app, include, router and route dependencies, then the endpoint.
  const { query, edit } = wasmProject(t, 'fastapi-router-factories');
  golden('fastapi-router-factories-items', query('GET /api/v1/items/7'));
  golden('fastapi-router-factories-staff', query('GET /api/v1/staff/reports'));
  const suppliers = query('POST /api/v1/suppliers/');
  assert.match(suppliers, /^3 app\/routers\/crud\.py:10 dependency guard \[router; via router dependencies; def app\/deps\.py:16\]$/m);
  assert.match(suppliers, /^handler app\/routers\/crud\.py:21 create_item$/m);
  assert.match(suppliers, /# complete: indexed backend chains/);
  // A factory called behind a flag that is off at the default config.
  const legacy = query('GET /legacy/3');
  golden('fastapi-router-factories-legacy', legacy);
  assert.doesNotMatch(legacy, /# complete/);

  // A factory chosen by a conditional expression: neither router is followed, and every answer is partial.
  edit('app/main.py', text => text.replace('app.include_router(staff.router',
    'app.include_router(build_crud_router("a", require_user, "/a") if settings.ENABLE_LEGACY else build_crud_router("b", require_user, "/b"))\n' +
    'app.include_router(staff.router'));
  assert.match(query('GET /b/1'), /^# partial: included router unresolved \(app\/main\.py:14\)$/m);
  assert.match(query('GET /api/v1/items/7'), /^# partial: included router unresolved \(app\/main\.py:14\)$/m);
  edit('app/main.py', text => text.replace(/^app\.include_router\(build_crud_router\("a".*\n/m, ''));
  assert.match(query('GET /api/v1/items/7'), /# complete: indexed backend chains/);

  // A factory whose body returns early under a guard its arguments decide is followed to the return it reaches.
  edit('app/routers/crud.py', text => text.replace('    return router\n', '    if resource == "none":\n        return None\n    return router\n'));
  assert.match(query('GET /api/v1/items/7'), /^handler app\/routers\/crud\.py:\d+ read_item$/m);
  // One whose guard is not decided at boot returns on some paths only: it is not followed.
  edit('app/routers/crud.py', text => text.replace('    if resource == "none":\n', '    if resource == input():\n'));
  assert.match(query('GET /api/v1/items/7'), /^# partial: included router unresolved \(app\/main\.py:12\)$/m);
  edit('app/routers/crud.py', text => text.replace('    if resource == input():\n        return None\n', ''));

  // A caller keyword the subclass already passes to APIRouter.__init__ is a TypeError: nothing about the router is assumed.
  edit('app/routers/staff.py', text => text.replace('tags=["staff"])', 'tags=["staff"], dependencies=[])'));
  const duplicate = query('GET /api/v1/staff/reports');
  assert.match(duplicate, /# partial: APIRouter subclass StaffRouter\.__init__ not resolved \(app\/routing\.py:39\)/);
  assert.doesNotMatch(duplicate, /# complete|route-middleware/);
  edit('app/routers/staff.py', text => text.replace(', dependencies=[])', ')'));

  // Class attributes APIRouter.__init__ assigns on the instance are never read; an __init__ with defaults the caller overrides.
  edit('app/routing.py', text => text.replace(/    def __init__\(self, \*\*kwargs\):\n.*\n/,
    '    route_class = TimedRoute\n\n    def __init__(self, *, prefix: str = "/staff", **kwargs):\n' +
    '        super().__init__(prefix=prefix, dependencies=[Depends(require_staff)], **kwargs)\n'));
  edit('app/routers/staff.py', text => text.replace('StaffRouter(prefix="/staff", ', 'StaffRouter('));
  const attribute = query('GET /api/v1/staff/reports');
  assert.match(attribute, /^# not shown: class attribute StaffRouter\.route_class \(app\/routing\.py:39\), replaced by APIRouter\.__init__$/m);
  assert.doesNotMatch(attribute, /route-middleware/);
  assert.match(attribute, /^1 app\/main\.py:10 middleware GZipMiddleware\(minimum_size=1000\) .*\n2 app\/routing\.py:42 dependency require_staff .*\n3 app\/routers\/staff\.py:9 dependency rate_limit /m);
  assert.match(attribute, /# complete: indexed backend chains/);

  // Dependencies the caller passes are appended after the subclass's own: APIRouter keeps the list order.
  edit('app/routing.py', text => text.replace('prefix: str = "/staff", **kwargs):', 'prefix: str = "/staff", dependencies=None, **kwargs):')
    .replace('dependencies=[Depends(require_staff)], **kwargs)', 'dependencies=[Depends(require_staff), *(dependencies or [])], **kwargs)'));
  edit('app/routers/staff.py', text => text.replace('from ..deps import rate_limit', 'from ..deps import rate_limit, require_user')
    .replace('StaffRouter(', 'StaffRouter(dependencies=[Depends(require_user)], '));
  const concatenated = query('GET /api/v1/staff/reports');
  assert.match(concatenated, /^2 app\/routing\.py:42 dependency require_staff .*\n3 app\/routers\/staff\.py:6 dependency require_user .*\n4 app\/routers\/staff\.py:9 dependency rate_limit /m);
  assert.match(concatenated, /# complete: indexed backend chains/);
  // Anything else spread into the list is not assumed.
  edit('app/routing.py', text => text.replace('*(dependencies or [])', '*extra_dependencies()'));
  assert.match(query('GET /api/v1/staff/reports'), /^# partial: dependencies spread unresolved \(app\/routing\.py:42\)$/m);
  edit('app/routing.py', text => text.replace('*extra_dependencies()', '*(dependencies or [])'));

  // Members that change how routes are registered or served are partial, also for requests no indexed route matches.
  edit('app/routing.py', text => text.replace('    route_class = TimedRoute\n',
    '    def add_api_route(self, path, endpoint, **kwargs):\n        super().add_api_route(path.rstrip("/"), endpoint, **kwargs)\n'));
  assert.match(query('GET /api/v1/staff/reports'), /^# partial: APIRouter subclass member StaffRouter\.add_api_route not resolved \(app\/routing\.py:39\)$/m);
  assert.match(query('GET /api/v1/staff/other'), /^# partial: APIRouter subclass member StaffRouter\.add_api_route not resolved \(app\/routing\.py:39\)$/m);

  // A route class that overrides more than get_route_handler, or one from another package, is not shown as a layer.
  edit('app/routing.py', text => text.replace('class AuditedRoute(TimedRoute):\n',
    'class AuditedRoute(TimedRoute):\n    def matches(self, scope):\n        return super().matches(scope)\n\n'));
  const odd = query('GET /api/v1/items/7');
  assert.match(odd, /# complete: indexed backend chains/);
  edit('app/routers/crud.py', text => text.replace('route_class=TimedRoute)', 'route_class=AuditedRoute)').replace('import TimedRoute', 'import AuditedRoute'));
  const unresolved = query('GET /api/v1/items/7');
  assert.match(unresolved, /^# partial: custom route class unresolved \(app\/routers\/crud\.py:10\)$/m);
  assert.doesNotMatch(unresolved, /route-middleware|# complete/);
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
  const plain = query('GET /api/ping');
  assert.doesNotMatch(plain, /overridden by env file/, plain);
  assert.match(plain, /^# partial: settings default assumed \(main\.py:7\)$/m, plain);
  fs.renameSync(path.join(cwd, 'prefix.env'), path.join(cwd, '.env'));
  assert.match(query('GET /api/ping'), /settings prefix may be overridden by env file \(\.env:1\)/);
});

test('FastAPI keeps later answers partial when an env file can move a settings-derived prefix', t => {
  // Runtime (fastapi 0.79.1, .env API_PREFIX=/api): GET /api/v1/health runs require_admin and admin_health, because
  // the router included first now sits at /api. Routes registered before it, and other apps, are unaffected.
  const { cwd, query, edit } = wasmProject(t, 'fastapi-env-prefix');
  const env = /^# partial: settings prefix may be overridden by env file \(\.env:1\)$/m;
  const later = query('GET /api/v1/health');
  assert.match(later, /^handler main\.py:\d+ public_health$/m);
  assert.match(later, env);
  assert.doesNotMatch(later, /^# complete/m);
  assert.match(query('GET /nothing/here'), env);
  assert.match(query('GET /status'), /^# complete: indexed backend chains$/m);
  fs.rmSync(path.join(cwd, '.env'));
  edit('main.py', text => text.replace('    class Config:\n        env_file = ".env"\n', ''));
  // Without an env file, an env var may still set API_PREFIX.
  const vars = query('GET /api/v1/health');
  assert.doesNotMatch(vars, env);
  assert.ok(vars.split('\n').includes('# partial: prefix from settings.api_prefix may be overridden by environment (main.py:30)'), vars);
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

test('FastAPI runs registration helpers and middleware list factories', t => {
  const factory = wasmProject(t, 'fastapi-review/helpers-factory');
  const user = factory.query('GET /api/v1/user');
  golden('fastapi-review-helpers-factory', user);
  assert.doesNotMatch(user, /router passed to an unresolved call|middleware list unresolved/);
  factory.edit('main.py', content => content.replace('init_routers(app_=app_)', 'init_routers(app_, *extra)'));
  const call = factory.query('GET /api/v1/user').split('\n').map(line => line.trim());
  assert.ok(call.includes('# partial: router passed to an unresolved call (main.py:57)'), call.join('\n'));
  const fixture = path.join(__dirname, 'fixtures/fastapi-review/helpers-factory/main.py');
  factory.edit('main.py', () => fs.readFileSync(fixture, 'utf8').replace(
    '    return [Middleware(Outer, label="Outer"), Middleware(Inner)]',
    '    middleware = [Middleware(Outer, label="Outer")]\n    add_inner(middleware)\n    return middleware\n\n' +
    'def add_inner(middleware):\n    middleware.append(Middleware(Inner))'));
  const appended = factory.query('GET /api/v1/user');
  assert.match(appended, /^# partial: middleware list unresolved \(main.py:\d+\)$/m);
  assert.doesNotMatch(appended, /^# complete:/m);
  factory.edit('main.py', () => fs.readFileSync(fixture, 'utf8').replace(
    '    init_layers(app_)\n', '    return_layers(app_)\n').replace(
    'def create_app():', 'def return_layers(app_):\n    return init_layers(app_)\n\ndef create_app():'));
  // A helper called in a return expression is not run as a helper: its call site stays partial.
  const returned = factory.query('GET /api/v1/user');
  assert.match(returned, /^# partial: router passed to an unresolved call \(main.py:\d+\)$/m, returned);
  assert.doesNotMatch(returned, /^# complete:/m);

  const global = wasmProject(t, 'fastapi-review/helpers-global');
  golden('fastapi-review-helpers-global', global.query('GET /api/users/self'));
  assert.match(global.query('POST /api/auth/token'), /^handler main.py:\d+ get_token$/m);
  global.edit('main.py', content => content.replace('api_routers()\n', 'import registry\nregistry.extend(users)\napi_routers()\n'));
  const missing = global.query('GET /api/users/other');
  assert.match(missing, /: 0 results/);
  assert.match(missing, /# partial: router passed to an unresolved call \(main.py:35\)/);
});

test('FastAPI keeps a helper called in a return expression or a call argument partial', t => {
  const { query, edit } = wasmProject(t, 'fastapi-review/helpers-return');
  const output = query('GET /ping');
  golden('fastapi-review-helpers-return', output);
  assert.match(output, /^# partial: router passed to an unresolved call \(main.py:15\)$/m, output);
  const partial = (result, line) => {
    assert.match(result, new RegExp(`^# partial: router passed to an unresolved call \\(main.py:${line}\\)$`, 'm'), result);
    assert.doesNotMatch(result, /^# complete:/m, result);
  };
  const imports = 'from fastapi import FastAPI\nfrom starlette.middleware.cors import CORSMiddleware\n' +
    'from starlette.middleware.gzip import GZipMiddleware\n\n';
  const route = '\napp = create_app()\n\n@app.get("/health")\ndef health():\n    return {"ok": True}\n';
  // A setup helper followed by a helper returned from the factory: the returned helper runs last at runtime.
  edit('main.py', () => imports + 'def init_cors(app):\n    app.add_middleware(CORSMiddleware, allow_origins=["*"])\n\n' +
    'def init_compression(app):\n    app.add_middleware(GZipMiddleware)\n    return app\n\n' +
    'def create_app():\n    app = FastAPI()\n    init_cors(app)\n    return init_compression(app)\n' + route);
  partial(query('GET /health'), 15);
  // A registration nested in another call's argument inside a helper.
  edit('main.py', () => imports + 'def setup(app):\n    print(app.add_middleware(GZipMiddleware))\n\n' +
    'def create_app():\n    app = FastAPI()\n    setup(app)\n    return app\n' + route);
  partial(query('GET /health'), 6);
  // A returned call that passes the app on to an unindexed import stays partial; a resolved no-op does not.
  const proxied = body => imports + 'from plugins import configure\n\n' + `def proxy(app):\n    ${body}\n    return app\n\n` +
    'def setup(app):\n    app.add_middleware(GZipMiddleware)\n    return proxy(app)\n\n' +
    'def create_app():\n    app = FastAPI()\n    setup(app)\n    return app\n' + route;
  edit('main.py', () => proxied('configure(app)'));
  partial(query('GET /health'), 13);
  edit('main.py', () => proxied('pass'));
  const inert = query('GET /health');
  assert.match(inert, /^# complete:/m, inert);
  assert.match(inert, /middleware GZipMiddleware/, inert);
  // A helper run as a factory that returns a registration on a module-level app.
  edit('main.py', () => imports + 'app = FastAPI()\n\ndef setup():\n    return app.add_middleware(GZipMiddleware)\n\n' +
    'result = setup()\n\n@app.get("/health")\ndef health():\n    return {"ok": True}\n');
  partial(query('GET /health'), 8);
});

test('FastAPI resolves a middleware list factory only for a list built in the factory', t => {
  const { cwd, query } = wasmProject(t, 'fastapi-review/helpers-global');
  const imports = 'from fastapi import FastAPI\nfrom starlette.middleware import Middleware\n' +
    'from starlette.middleware.cors import CORSMiddleware\nfrom starlette.middleware.gzip import GZipMiddleware\n\n';
  // The factory is defined in main.py, or in config.py and imported.
  const write = (factory, imported = false) => {
    if (imported) fs.writeFileSync(path.join(cwd, 'config.py'), imports + factory);
    fs.writeFileSync(path.join(cwd, 'main.py'), imports + (imported ? 'from config import mk\n' : factory) +
      '\napp = FastAPI(middleware=mk())\n\n@app.get("/x")\ndef x():\n    return {}\n');
    return query('GET /x');
  };
  const unresolved = output => {
    assert.match(output, /^# partial: middleware list unresolved \(main.py:\d+\)$/m, output);
    assert.doesNotMatch(output, /^# complete:/m, output);
  };
  // A module-level list that a configuration helper elsewhere may change before the app is built.
  unresolved(write('import os\n\nmiddleware = [Middleware(GZipMiddleware)]\n\ndef configure_cors():\n' +
    '    middleware.insert(0, Middleware(CORSMiddleware, allow_origins=["*"]))\n\n' +
    'if os.getenv("ENABLE_CORS") == "1":\n    configure_cors()\n\ndef mk():\n    return middleware\n', true));
  // A module-level list nothing changes in place is read like a local one.
  const global = write('MW = [Middleware(GZipMiddleware)]\n\ndef mk():\n    return MW\n');
  assert.match(global, /^1 main.py:\d+ middleware GZipMiddleware \[app; middleware=\]$/m, global);
  unresolved(write('MW = [Middleware(GZipMiddleware)]\n\ndef grow():\n    MW.append(Middleware(CORSMiddleware))\n\ndef mk():\n    return MW\n'));
  // A local list that is aliased or used anywhere besides its literal, appends and return.
  unresolved(write('def mk():\n    mw = [Middleware(GZipMiddleware)]\n    other = mw\n    other.append(Middleware(CORSMiddleware))\n    return mw\n'));
  unresolved(write('import os\n\ndef mk():\n    mw = [Middleware(GZipMiddleware)]\n    if os.getenv("X"):\n' +
    '        mw.append(Middleware(CORSMiddleware))\n    return mw\n'));
  // A local literal with top-level appends of Middleware(...) keeps the appended order.
  const appended = write('def mk():\n    mw = [Middleware(GZipMiddleware)]\n    mw.append(Middleware(CORSMiddleware))\n    return mw\n');
  assert.match(appended, /^1 main.py:\d+ middleware GZipMiddleware \[app; middleware=\]\n2 main.py:\d+ middleware CORSMiddleware \[app; middleware=\]$/m, appended);
  assert.match(appended, /^# complete:/m, appended);
});

test('FastAPI imports package submodules named in the package initializer', t => {
  const { cwd, edit, query } = wasmProject(t, 'fastapi-review/helpers-global');
  fs.mkdirSync(path.join(cwd, 'pkg'));
  fs.writeFileSync(path.join(cwd, 'pkg/__init__.py'),
    'from fastapi import APIRouter\nfrom . import items\n\nrouter = APIRouter(prefix="/pkg")\nrouter.include_router(items.router)\n');
  fs.writeFileSync(path.join(cwd, 'pkg/items.py'),
    'from fastapi import APIRouter\n\nrouter = APIRouter()\n\n@router.get("/items")\ndef items():\n    return {}\n');
  edit('main.py', content => content.replace('api_routers()\n', 'import pkg\napp.include_router(pkg.router)\napi_routers()\n'));
  const output = query('GET /pkg/items');
  assert.match(output, /^handler pkg\/items.py:\d+ items$/m);
  assert.doesNotMatch(output, /included router unresolved/);
});

test('Gin marks only branch registrations conditional and skips unreachable depth reports', t => {
  const { query, edit } = wasmProject(t, 'gin-cond');
  for (const route of ['health', 'extra', 'after']) golden(`gin-cond-${route}`, query(`GET /${route}`));
  // The chain continues past the depth limit (12 calls) at the end of the file, so the golden lines do not move.
  edit('main.go', source => source.replace('func l8(s string) string { return strings.ToUpper(s) }',
    'func l8(s string) string { return l9(s) }') + 'func l9(s string) string { return l10(s) }\n' +
    'func l10(s string) string { return l11(s) }\nfunc l11(s string) string { return l12(s) }\n' +
    'func l12(s string) string { gin.New().GET("/deep", Endpoint); return strings.ToUpper(s) }\n');
  assert.match(query('GET /health'), /# partial: Gin registration call depth exceeded \(main.go:\d+\)/);
});

test('FastAPI treats code after a helper early return as conditional and follows helper chains', t => {
  const { cwd, query } = wasmProject(t, 'fastapi-review/helpers-global');
  const write = source => fs.writeFileSync(path.join(cwd, 'main.py'), source);
  const header = 'import os\nfrom fastapi import FastAPI, APIRouter\nfrom starlette.middleware.base import BaseHTTPMiddleware\n\n' +
    'class Added(BaseHTTPMiddleware):\n    pass\n\napp = FastAPI()\nr = APIRouter()\n\n@r.get("/x")\ndef x():\n    return {}\n\n' +
    '@app.get("/y")\ndef y():\n    return {}\n\n';
  write(header + 'def setup(app_):\n    if not os.path.exists("flag"):\n        return\n    app_.add_middleware(Added)\n\nsetup(app)\n');
  const middleware = query('GET /y');
  assert.match(middleware, /^1 main.py:\d+ middleware Added .*\[cond\]$/m);
  assert.doesNotMatch(middleware, /^# complete:/m);
  write(header + 'def routes():\n    if os.path.exists("flag"):\n        return\n    app.include_router(r)\n\nroutes()\n');
  const include = query('GET /x');
  assert.match(include, /^handler main.py:\d+ x \[cond\]$/m);
  assert.doesNotMatch(include, /^# complete:/m);
  // Early returns guarded by unset os.getenv evaluate at default without [cond] and record the assumption.
  write(header + 'def setup(app_):\n    if not os.getenv("X"):\n        return\n    app_.add_middleware(Added)\n\nsetup(app)\n');
  const offMw = query('GET /y');
  assert.doesNotMatch(offMw, /middleware Added/m);
  assert.match(offMw, /^# assumes X unset -> default None \(main\.py:\d+; env may override\)$/m);
  assert.doesNotMatch(offMw, /^# complete:/m);
  write(header + 'def routes():\n    if os.getenv("X"):\n        return\n    app.include_router(r)\n\nroutes()\n');
  const onRoute = query('GET /x');
  assert.match(onRoute, /^handler main.py:\d+ x$/m);
  assert.match(onRoute, /^# assumes X unset -> default None \(main\.py:\d+; env may override\)$/m);
  write(header + 'def inner():\n    app.add_middleware(Added)\n\ndef outer():\n    inner()\n\nouter()\n');
  const chain = query('GET /y');
  assert.match(chain, /^1 main.py:\d+ middleware Added \[app; add_middleware; def main.py:5\]$/m);
  assert.match(chain, /^# complete:/m);
});

test('Gin keeps early returns, short-circuit operands, captured engines and build-tagged constants partial', t => {
  const { cwd, query } = wasmProject(t, 'gin-cond');
  const write = (body, files = {}) => {
    for (const file of fs.readdirSync(cwd).filter(file => file.endsWith('.go'))) fs.rmSync(path.join(cwd, file));
    fs.writeFileSync(path.join(cwd, 'main.go'), 'package main\nimport ("os"; "github.com/gin-gonic/gin")\nvar _ = os.Getenv\n' +
      'func Auth(c *gin.Context) { c.Next() }\nfunc Other(c *gin.Context) { c.Next() }\nfunc Endpoint(c *gin.Context) {}\n' + body);
    for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(cwd, file), source);
    return query('GET /x');
  };
  const conditional = (output, layer) => {
    assert.match(output, new RegExp(`^1 main.go:\\d+ engine-middleware ${layer} .*\\[cond\\]$`, 'm'), output);
    assert.doesNotMatch(output, /^# complete:/m, output);
  };
  // An early return that hands the engine back, by result or through the receiver, skips later layers for served routes.
  conditional(write('func build() *gin.Engine { r := gin.New(); if os.Getenv("X") == "" { return r }; r.Use(Auth); return r }\n' +
    'func main() { r := build(); r.GET("/x", Endpoint); r.Run() }\n'), 'Auth');
  conditional(write('type S struct { r *gin.Engine }\n' +
    'func (s *S) setup() error { s.r = gin.New(); if os.Getenv("X") == "" { return nil }; s.r.Use(Auth); return nil }\n' +
    'func main() { s := &S{}; s.setup(); s.r.GET("/x", Endpoint); s.r.Run() }\n'), 'Auth');
  // A return nested in conditionals is still an early return.
  conditional(write('func reg(g *gin.Engine) { if os.Getenv("A") != "" { if os.Getenv("B") != "" { return } }; g.Use(Auth) }\n' +
    'func main() { g := gin.New(); reg(g); g.GET("/x", Endpoint); g.Run() }\n'), 'Auth');
  // The right operand of && and || runs only when the left one does not decide the result.
  const short = write('func register(g *gin.Engine, h gin.HandlerFunc) bool { g.Use(h); return true }\n' +
    'func main() { g := gin.New(); if false && register(g, Auth) {}; if os.Getenv("A") != "" || register(g, Other) {}\n' +
    'g.GET("/x", Endpoint); g.Run() }\n');
  conditional(short, 'Other');
  assert.doesNotMatch(short, /Auth/);
  // A closure capturing the engine reaches Gin even when no argument is a router.
  const depth = write(Array.from({ length: 11 }, (_, i) => `func f${i + 1}(cb func()) { f${i + 2}(cb) }\n`).join('') +
    'func f12(cb func()) { cb() }\nfunc main() { g := gin.New(); f1(func() { g.Use(Auth) }); g.GET("/x", Endpoint) }\n');
  assert.match(depth, /# partial: Gin registration call depth exceeded/);
  // A constant that differs between build-tagged files is not decided.
  conditional(write('func main() { r := gin.New(); if debug { r.Use(Auth) }; r.GET("/x", Endpoint); r.Run() }\n', {
    'dev.go': '//go:build !prod\n\npackage main\n\nconst debug = false\n',
    'prod.go': '//go:build prod\n\npackage main\n\nconst debug = true\n'
  }), 'Auth');
  // An early return that returns nil and stores the engine nowhere a caller can see stays ambient.
  const ambient = write('func build() (*gin.Engine, error) { r := gin.New(); if os.Getenv("X") == "" { return nil, nil }; ' +
    'r.Use(Auth); return r, nil }\nfunc main() { r, _ := build(); r.GET("/x", Endpoint); r.Run() }\n');
  assert.match(ambient, /^1 main.go:\d+ engine-middleware Auth \[app; r.Use; def main.go:4\]$/m, ambient);
  assert.match(ambient, /^# complete:/m, ambient);
});

test('Gin decides only unshadowed literal booleans and single unconstrained constants, and keeps function callbacks past depth', t => {
  const { cwd, query } = wasmProject(t, 'gin-cond');
  const write = (body, files = {}) => {
    for (const file of fs.readdirSync(cwd).filter(file => file.endsWith('.go'))) fs.rmSync(path.join(cwd, file));
    fs.writeFileSync(path.join(cwd, 'main.go'), 'package main\nimport "github.com/gin-gonic/gin"\n' +
      'func Auth(c *gin.Context) { c.Next() }\nfunc Other(c *gin.Context) { c.Next() }\nfunc Endpoint(c *gin.Context) {}\n' + body);
    for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(cwd, file), source);
    return query('GET /x');
  };
  const conditional = output => {
    assert.match(output, /^1 main.go:\d+ engine-middleware Auth .*\[cond\]$/m, output);
    assert.doesNotMatch(output, /^# complete:/m, output);
  };
  const guarded = 'func main() { r := gin.New(); if mode == "on" { r.Use(Auth) }; r.GET("/x", Endpoint); r.Run() }\n';
  // A string constant that differs between build-tagged files, or is declared only under a constraint, is not decided.
  conditional(write(guarded, {
    'dev.go': '//go:build !prod\n\npackage main\n\nconst mode = "off"\n',
    'prod.go': '//go:build prod\n\npackage main\n\nconst mode = "on"\n'
  }));
  conditional(write(guarded, { 'prod.go': '// +build prod\n\npackage main\n\nconst mode = "on"\n' }));
  conditional(write('func main() { r := gin.New(); if debug { r.Use(Auth) }; r.GET("/x", Endpoint); r.Run() }\n',
    { 'flags_linux.go': 'package main\n\nconst debug = false\n' }));
  // Redeclared true, false or constants are not decided.
  conditional(write('func main() { r := gin.New(); false := true; if false { r.Use(Auth) }; r.GET("/x", Endpoint); r.Run() }\n'));
  conditional(write('const false = true\nfunc main() { r := gin.New(); if false { r.Use(Auth) }; r.GET("/x", Endpoint); r.Run() }\n'));
  conditional(write('const mode = "off"\n' +
    'func main() { r := gin.New(); mode := "on"; if mode == "on" { r.Use(Auth) }; r.GET("/x", Endpoint); r.Run() }\n'));
  // Unshadowed literals and a single unconstrained constant are still decided.
  const decided = write('const mode = "off"\nfunc main() { r := gin.New(); if mode == "on" { r.Use(Other) }; if false { r.Use(Other) }\n' +
    'if true { r.Use(Auth) }; r.GET("/x", Endpoint); r.Run() }\n');
  assert.match(decided, /^1 main.go:\d+ engine-middleware Auth \[app; r.Use; def main.go:3\]$/m, decided);
  assert.doesNotMatch(decided, /Other/);
  assert.match(decided, /^# complete:/m, decided);
  // A plain function passed as a callback past the depth limit may reach Gin.
  const depth = write('var g *gin.Engine\nfunc reg() { g.Use(Auth) }\n' +
    Array.from({ length: 12 }, (_, i) => `func f${i + 1}(cb func()) { f${i + 2}(cb) }\n`).join('') +
    'func f13(cb func()) { cb() }\nfunc main() { g = gin.New(); f1(reg); g.GET("/x", Endpoint); g.Run() }\n');
  assert.match(depth, /# partial: Gin registration call depth exceeded/, depth);
  assert.doesNotMatch(depth, /^# complete:/m, depth);
  // An opaque call result is not a function value: a deep non-Gin chain carrying one stays complete.
  const opaque = write('import "fmt"\ntype T struct { s string }\n' +
    Array.from({ length: 12 }, (_, i) => `func f${i + 1}(t *T) { f${i + 2}(t) }\n`).join('') +
    'func f13(t *T) { _ = t.s }\nfunc main() { g := gin.New(); f1(&T{s: fmt.Sprintf("%d", 1)}); g.GET("/x", Endpoint); g.Run() }\n');
  assert.doesNotMatch(opaque, /depth exceeded/, opaque);
  assert.match(opaque, /^# complete:/m, opaque);
});

test('FastAPI keeps a partial where registration helper traversal stops', t => {
  const { cwd, query } = wasmProject(t, 'fastapi-review/helpers-global');
  const header = 'from fastapi import FastAPI\n\nclass Auth:\n    def __init__(self, app): self.app = app\n' +
    '    async def __call__(self, s, r, w): await self.app(s, r, w)\n\napp = FastAPI()\n\n' +
    '@app.get("/x")\ndef x():\n    return {}\n\n';
  const chain = (count, registersEach) => {
    let source = header;
    for (let i = 1; i <= count; i++) {
      source += `def h${i}():\n` + (registersEach || i === count ? '    app.add_middleware(Auth)\n' : '') +
        (i < count ? `    h${i + 1}()\n` : '') + '\n';
    }
    fs.writeFileSync(path.join(cwd, 'main.py'), source + 'h1()\n');
    return query('GET /x');
  };
  const eight = chain(8, false);
  assert.match(eight, /^1 main.py:\d+ middleware Auth /m, eight);
  assert.match(eight, /^# complete:/m, eight);
  const nine = chain(9, false);
  assert.match(nine, /# partial: FastAPI registration helper depth exceeded \(main.py:\d+\)/, nine);
  assert.doesNotMatch(nine, /^# complete:/m, nine);
  const deep = chain(10, true);
  assert.equal(deep.split('\n').filter(line => /^\d+ main.py:\d+ middleware Auth /.test(line)).length, 8, deep);
  assert.match(deep, /# partial: FastAPI registration helper depth exceeded/, deep);
  // The search for a module-level registration stops after 64 functions and keeps a partial.
  let wide = header;
  for (let i = 1; i <= 70; i++) wide += `def a${i}():\n    ` + (i === 70 ? 'app.add_middleware(Auth)' : 'pass') + '\n\n';
  wide += 'def setup():\n' + Array.from({ length: 70 }, (_, i) => `    a${i + 1}()\n`).join('') + '\nsetup()\n';
  fs.writeFileSync(path.join(cwd, 'main.py'), wide);
  const cut = query('GET /x');
  assert.match(cut, /# partial: FastAPI registration helper depth exceeded/, cut);
  assert.doesNotMatch(cut, /^# complete:/m, cut);
});

test('Gin keeps routes after a serve-and-return conditional, and leaves escaped strings undecided', t => {
  const { cwd, query } = wasmProject(t, 'gin-cond');
  const write = body => {
    for (const file of fs.readdirSync(cwd).filter(file => file.endsWith('.go'))) fs.rmSync(path.join(cwd, file));
    fs.writeFileSync(path.join(cwd, 'main.go'), 'package main\nimport ("os"; "github.com/gin-gonic/gin")\nvar _ = os.Getenv\n' +
      'func Auth(c *gin.Context) { c.Next() }\nfunc Endpoint(c *gin.Context) {}\n' + body);
    return query('GET /x');
  };
  // main serves the engine and returns before adding later layers and routes.
  const served = write('func main() { r := gin.New(); if os.Getenv("HEALTH_ONLY") != "" { r.Run(); return }\n' +
    'r.Use(Auth); r.GET("/x", Endpoint); r.Run() }\n');
  assert.match(served, /^1 main.go:\d+ engine-middleware Auth /m, served);
  assert.match(served, /^handler main.go:\d+ Endpoint .*\[cond\]$/m, served);
  assert.doesNotMatch(served, /^# complete:/m, served);
  // The same in a helper that creates and serves the engine.
  const helper = write('func start() { r := gin.New(); if os.Getenv("HEALTH_ONLY") != "" { r.Run(); return }\n' +
    'r.Use(Auth); r.GET("/x", Endpoint); r.Run() }\nfunc main() { start() }\n');
  assert.match(helper, /^handler main.go:\d+ Endpoint .*\[cond\]$/m, helper);
  assert.doesNotMatch(helper, /^# complete:/m, helper);
  // A return in main before anything is served still ends the program.
  const exits = write('func main() { r := gin.New(); if os.Getenv("X") != "" { return }\n' +
    'r.Use(Auth); r.GET("/x", Endpoint); r.Run() }\n');
  assert.match(exits, /^1 main.go:\d+ engine-middleware Auth \[app; r.Use; def main.go:\d+\]$/m, exits);
  assert.match(exits, /^# complete:/m, exits);
  // Byte escapes are not folded: "caf\xc3\xa9" equals "café" in Go.
  const escaped = write('func main() { r := gin.New(); if "café" == "caf\\xc3\\xa9" { r.Use(Auth) }; r.GET("/x", Endpoint); r.Run() }\n');
  assert.match(escaped, /^1 main.go:\d+ engine-middleware Auth .*\[cond\]$/m, escaped);
  assert.doesNotMatch(escaped, /^# complete:/m, escaped);
});

test('FastAPI searches a helper once per call binding and keeps splat-called global helpers partial', t => {
  const { cwd, query } = wasmProject(t, 'fastapi-review/helpers-global');
  const header = 'from fastapi import FastAPI\nfrom starlette.middleware.gzip import GZipMiddleware\n\napp = FastAPI()\n\n' +
    '@app.get("/x")\ndef x():\n    return {}\n\n';
  const write = source => fs.writeFileSync(path.join(cwd, 'main.py'), header + source);
  // The first call binds a non-router; the second binds the app.
  write('registry = {}\n\ndef install(target):\n    target.add_middleware(GZipMiddleware)\n\n' +
    'def configure():\n    install(registry)\n    install(app)\n\nconfigure()\n');
  const twice = query('GET /x');
  assert.match(twice, /^1 main.py:\d+ middleware GZipMiddleware /m, twice);
  // A helper called with **options can still register on the module-level app.
  write('options = {}\n\ndef configure(**kwargs):\n    app.add_middleware(GZipMiddleware)\n\nconfigure(**options)\n');
  const splat = query('GET /x');
  assert.match(splat, /# partial: FastAPI registration helper arguments unresolved \(main.py:\d+\)/, splat);
  assert.doesNotMatch(splat, /^# complete:/m, splat);
});

test('Gin follows cobra command hooks, init-filled router slices and a library engine registry', t => {
  const { query } = wasmProject(t, 'gin-indirect');
  // Verified against gin v1.10.0 and cobra v1.8.1 with httptest (main_test.go):
  // GET /api/v1/sys-api/list: RequestId > Cors > Audit > handler ListApi
  // GET /api/v1/sys-user/7: RequestId > Cors > Audit > JWT > AuthCheckRole > handler GetUser
  const api = query('GET /api/v1/sys-api/list');
  golden('gin-indirect-api', api);
  // sysAudit.go precedes sys_api.go in byte order ('A' < '_'), so its init registers Audit on v1 first.
  assert.match(api, /^3 router\/sysAudit.go:\d+ group-middleware common.Audit\(\)/m);
  const user = query('GET /api/v1/sys-user/7');
  golden('gin-indirect-user', user);
  for (const output of [api, user]) {
    assert.match(output, /cobra "server" RunE/);
    assert.doesNotMatch(output, /Late/);
  }
});

test('Gin follows a go-admin style server: root command in another package, library engine registry, router slices', t => {
  const { query } = wasmProject(t, 'gin-go-admin');
  // Registration-time snapshot: initRouter() adds the engine middleware before the AppRouters loop registers routes.
  const user = query('GET /api/v1/sys-user');
  golden('gin-go-admin-user', user);
  const names = [...user.matchAll(/^\d+ \S+ [a-z-]+ (\S+)/gm)].map(match => match[1]);
  assert.deepEqual(names, ['handler.TlsHandler()', 'middleware.Sentinel()', 'middleware.RequestId(pkg.TrafficKey)', 'api.SetRequestLogger',
    'middleware.DemoEvn()', 'middleware.WithContextDb', 'middleware.LoggerToFile()', 'middleware.CustomError', 'middleware.NoCache',
    'middleware.Options', 'middleware.Secure', 'authMiddleware.MiddlewareFunc()', 'middleware.AuthCheckRole()', 'actions.PermissionAction()']);
  assert.match(user, /^handler app\/admin\/apis\/sys_user.go:\d+ SysUser.GetPage$/m);
  const login = query('POST /api/v1/login');
  golden('gin-go-admin-login', login);
  assert.match(login, /^handler app\/admin\/router\/init_router.go:\d+ authMiddleware.LoginHandler$/m);
  assert.doesNotMatch(login, /group-middleware/);
  for (const output of [user, login]) {
    assert.match(output, /cobra "server" RunE/);
    // The TLS middleware depends on configuration. Nothing else is partial: the go:build ignore generator in the module
    // root and the tool programs neither replace the server's main nor leave partials.
    assert.deepEqual(output.match(/^# partial: .*/gm), ['# partial: conditional registration (cmd/api/server.go:112)']);
  }
});

test('Gin never reports a silent 0 results when a cobra selection, registry or helper chain is unresolved', t => {
  const { query, edit, cwd } = wasmProject(t, 'gin-go-admin');
  const original = file => fs.readFileSync(path.join(__dirname, 'fixtures/gin-go-admin', file), 'utf8');
  const restore = file => fs.writeFileSync(path.join(cwd, file), original(file));
  const missing = (reason, file) => {
    const output = query('GET /api/v1/sys-user');
    assert.match(output, /: 0 results/, output);
    // The specific reason is listed first.
    assert.match(output.match(/^# partial: .*/m)?.[0] ?? '', reason, output);
    restore(file);
  };
  // When main cannot be followed to the engine, the router helpers that take it still register their routes: found, on
  // an engine of unresolved origin, never complete.
  const found = (reasons, file) => {
    const output = query('GET /api/v1/sys-user');
    assert.match(output, /^# route: app\/admin\/router\/sys_user.go:\d+ GET \/api\/v1\/sys-user$/m, output);
    for (const reason of reasons) assert.match(output, reason, output);
    assert.doesNotMatch(output, /^# complete/m, output);
    restore(file);
  };
  const origin = /^# partial: engine origin unresolved \(app\/admin\/router\/init_router.go:\d+\)$/m;
  const entry = /^# partial: entry unresolved: router.initRouter followed without a caller from main \(app\/admin\/router\/init_router.go:\d+\)$/m;
  // The root command comes from a library wrapper: Execute is not a resolved cobra.Command.
  edit('cmd/cobra.go', source => source.replace('var rootCmd = &cobra.Command{', 'var rootCmd = cli.Root(&cobra.Command{')
    .replace('\t},\n}\n\nfunc tip', '\t},\n})\n\nfunc tip').replace('import (', 'import (\n\t"github.com/acme/cli"'));
  found([/^# partial: cobra command selection unresolved: rootCmd.Execute is not a resolved cobra.Command \(cmd\/cobra.go:\d+\)$/m, origin, entry],
    'cmd/cobra.go');
  // Execute runs through a library: no root command Execute call is reached from main.
  edit('cmd/cobra.go', source => source.replace('if err := rootCmd.Execute(); err != nil {', 'if err := cli.Run(rootCmd.Execute); err != nil {')
    .replace('import (', 'import (\n\t"github.com/acme/cli"'));
  found([origin, entry], 'cmd/cobra.go');
  // No command's hooks reach Gin (the server starts inside a library).
  edit('cmd/api/server.go', source => source.replace('return run()', 'return lib.Start()').replace('import (', 'import (\n\t"github.com/acme/lib"'));
  found([origin, entry], 'cmd/api/server.go');
  // The registration function is handed to a library callback: followed as possibly called there, so its routes are
  // conditional and name the call.
  edit('cmd/api/server.go', source => source.replace('return run()', 'return lib.Serve(run)').replace('import (', 'import (\n\t"github.com/acme/lib"'));
  found([/^# partial: Gin registration function api.run passed to lib.Serve unresolved \(cmd\/api\/server.go:\d+\)$/m,
    /^# registered via: .*cobra "server" RunE > lib.Serve\(\.\.\.\) at cmd\/api\/server.go:\d+ > /m, /^handler \S+ SysUser.GetPage \[cond\]$/m],
  'cmd/api/server.go');
  // The router slice runs before the engine is stored in the library registry.
  edit('cmd/api/server.go', source => source.replace('\tinitRouter()\n\n\tfor _, f := range AppRouters {\n\t\tf()\n\t}',
    '\tfor _, f := range AppRouters {\n\t\tf()\n\t}\n\tinitRouter()'));
  missing(/# partial: Gin engine registry unresolved: h.\(\*gin.Engine\) before an engine was set \(app\/other\/router\/router.go:\d+\)/,
    'cmd/api/server.go');
  // A helper chain past the depth limit names the cut-off call even though other routes of the engine were found.
  edit('app/admin/router/router.go', source => source.replace('\tinitRouter(r, authMiddleware)', '\tw1(r, authMiddleware)\n}\n' +
    Array.from({ length: 5 }, (_, i) => `func w${i + 1}(r *gin.Engine, a *jwt.GinJWTMiddleware) { ${i < 4 ? `w${i + 2}` : 'initRouter'}(r, a) }`)
      .join('\n') + '\nfunc unused() {').replace('import (', 'import (\n\tjwt "github.com/go-admin-team/go-admin-core/sdk/pkg/jwtauth"'));
  missing(/# partial: Gin registration call depth exceeded \(app\/admin\/router\/init_router.go:\d+\)/, 'app/admin/router/router.go');
});

test('Gin keeps unmodeled cobra selections, router slices and engine registries partial', t => {
  const { query, edit, cwd } = wasmProject(t, 'gin-indirect');
  const partial = (reason, target = 'GET /api/v1/sys-api/list') => {
    const output = query(target);
    assert.match(output, reason, output);
    assert.doesNotMatch(output, /^# complete:/m, output);
  };
  const original = file => fs.readFileSync(path.join(__dirname, 'fixtures/gin-indirect', file), 'utf8');
  const restore = file => fs.writeFileSync(path.join(cwd, file), original(file));

  // A slice appended outside init() (here at request time) may hold more registrations than init order shows.
  edit('router/sys_api.go', source => source + '\nfunc Extend(c *gin.Context) { routerNoCheckRole = append(routerNoCheckRole, registerSysApiRouter) }\n');
  partial(/# partial: router function slice routerNoCheckRole unresolved \(router\/router.go:\d+\)/);
  restore('router/sys_api.go');
  // A conditional append inside init() is not unrolled either.
  edit('router/sysAudit.go', source => source.replace(
    'routerNoCheckRole = append(routerNoCheckRole, registerAuditRouter)',
    'if len(os.Args) > 1 { routerNoCheckRole = append(routerNoCheckRole, registerAuditRouter) }').replace('import (', 'import (\n\t"os"'));
  partial(/# partial: router function slice routerNoCheckRole unresolved/);
  restore('router/sysAudit.go');

  // Two subcommands that may register routes: the one that runs depends on os.Args.
  edit('cmd/version/version.go', source => source.replace('"fmt"', '"fmt"\n\t"github.com/gin-gonic/gin"')
    .replace('fmt.Println("v1.0.0")', 'fmt.Println("v1.0.0")\n\t\tgin.New().GET("/version", nil)'));
  partial(/# partial: cobra command selection unresolved: 2 commands may register routes \(cmd\/cobra.go:\d+\)/);
  restore('cmd/version/version.go');
  // A command escaping to an unknown call may get other hooks or children.
  edit('cmd/cobra.go', source => source.replace('rootCmd.AddCommand(version.StartCmd)',
    'rootCmd.AddCommand(version.StartCmd)\n\tplugins.Configure(rootCmd)').replace('import (', 'import (\n\t"example.org/plugins"'));
  partial(/# partial: cobra command selection unresolved: command tree or hooks unresolved/);
  restore('cmd/cobra.go');

  // A setter that may not run, or runs twice, leaves the registry unresolved.
  edit('cmd/api/server.go', source => source.replace('if h == nil {', 'if h == nil || len(log.Prefix()) > 0 {'));
  partial(/# partial: Gin engine registry unresolved \(cmd\/api\/server.go:\d+\)/);
  restore('cmd/api/server.go');
  edit('cmd/api/server.go', source => source.replace('r.Use(common.RequestId())', 'r.Use(common.RequestId())\n\tsdk.Runtime.SetEngine(gin.New())'));
  partial(/# partial: Gin engine registry unresolved/);
  restore('cmd/api/server.go');
  // Unrelated accessors on the same registry do not affect the engine.
  edit('cmd/api/server.go', source => source.replace('func setup() {',
    'func setup() {\n\tif db := sdk.Runtime.GetDb(); db == nil {\n\t\tsdk.Runtime.SetDb("memory")\n\t}'));
  const accessors = query('GET /api/v1/sys-api/list');
  assert.match(accessors, /# complete: indexed backend chains/, accessors);
  restore('cmd/api/server.go');
  // A getter read before the setter without the nil check that guards it.
  edit('cmd/api/server.go', source => source.replace('func setup() {', 'func setup() {\n\tcommon.InitMiddleware(sdk.Runtime.GetEngine().(*gin.Engine))'));
  partial(/# partial: Gin engine registry unresolved/);
  restore('cmd/api/server.go');
  // A type switch whose first case is not *gin.Engine is not decided.
  edit('router/router.go', source => source.replace('case *gin.Engine:', 'case nil:\n\t\tos.Exit(-1)\n\tcase *gin.Engine:'));
  partial(/# partial: conditional assignment of Gin router/);
});

test('Gin follows a cobra CLI server: spread loader middleware, an engine served as http.Handler, a config-field prefix', t => {
  const { query } = wasmProject(t, 'gin-ci-server');
  const repos = query('GET /api/user/repos');
  golden('gin-ci-server-repos', repos);
  // The loader's own layers, then the spread middleware arguments in call order, then the layers after the spread.
  const names = output => [...output.matchAll(/^\d+ \S+ [a-z-]+ (\S+)/gm)].map(match => match[1]);
  assert.deepEqual(names(repos), ['gin.Recovery()', 'func', 'middleware.Logger(time.RFC3339,', 'middleware.Version',
    'middleware.Config(cmd)', 'middleware.Store(_store)', 'session.SetUser()', 'token.Refresh', 'session.MustUser()']);
  assert.match(repos, /cobra "ci-server" RunE > router\.Load\(/);
  const pipelines = query('DELETE /api/repos/7/pipelines/3');
  golden('gin-ci-server-pipelines', pipelines);
  assert.match(pipelines, /^\d+ \S+ route-middleware session\.MustRepoAdmin\(\) /m);
  for (const output of [repos, pipelines, query('GET /healthz')]) {
    // The root path flag has no default: the prefix is "" unless a flag or the environment sets it.
    assert.deepEqual(output.match(/^# partial: .*/gm),
      ['# partial: config prefix server.Config.Server.RootPath matched at its default "" (flags or environment can set it) (server/router/router.go:31)']);
  }
  // The ping command reaches no Gin code; only the root command is followed.
  assert.doesNotMatch(repos, /ping/);
});

test('Gin keeps a config-field prefix optional unless its default is provably empty', t => {
  const { query, edit, cwd } = wasmProject(t, 'gin-ci-server');
  const original = file => fs.readFileSync(path.join(__dirname, 'fixtures/gin-ci-server', file), 'utf8');
  const restore = file => fs.writeFileSync(path.join(cwd, file), original(file));
  const optional = (file, change) => {
    edit(file, change);
    // Matched with or without a prefix, and partial naming the prefix.
    for (const target of ['GET /api/user/repos', 'GET /ci/api/user/repos']) {
      const output = query(target);
      assert.match(output, /^# route: server\/router\/api.go:17 GET \/<\?>\/api\/user\/repos$/m, output);
      assert.match(output, /^# partial: prefix unresolved: config field server\.Config\.Server\.RootPath; matched as an optional prefix \(server\/router\/router.go:31\)$/m, output);
      assert.doesNotMatch(output, /^# complete/m, output);
    }
    restore(file);
  };
  const empty = (file, change) => {
    edit(file, change);
    const output = query('GET /api/user/repos');
    assert.match(output, /^# route: server\/router\/api.go:17 GET \/api\/user\/repos$/m, output);
    assert.match(output, /config prefix server\.Config\.Server\.RootPath matched at its default ""/, output);
    restore(file);
  };
  // A flag default, a value derived from another flag, a decoded file, a literal, or a method on the config struct.
  optional('cmd/server/flags.go', source => source.replace('"root-path", ""', '"root-path", "/ci"'));
  optional('cmd/server/server.go', source => source.replace('server.Config.Server.Open = open',
    'if server.Config.Server.RootPath == "" {\n\t\tserver.Config.Server.RootPath = datasource\n\t}\n\tserver.Config.Server.Open = open'));
  optional('cmd/server/server.go', source => source.replace('return nil\n}\n', 'return json.Unmarshal([]byte(os.Getenv("CI_CONFIG")), &server.Config)\n}\n')
    .replace('import (', 'import (\n\t"encoding/json"\n\t"os"'));
  optional('cmd/server/server.go', source => source.replace('server.Config.Server.Open = open',
    'server.Config.Server.RootPath = "/ci"\n\tserver.Config.Server.Open = open'));
  optional('server/config.go', source => source.replace('}{}', '}{}\n\nfunc init() { Config.Server = defaults() }\n\n' +
    'func defaults() struct {\n\tAddr     string\n\tRootPath string\n\tOpen     bool\n} {\n\treturn Config.Server\n}'));
  // An environment variable, a trimmed one, and a local holding one are "" by default, as is the flag bound with "".
  empty('cmd/server/server.go', source => source.replace('server.Config.Server.Open = open',
    'server.Config.Server.RootPath = os.Getenv("CI_ROOT_PATH")\n\tserver.Config.Server.Open = open').replace('import (', 'import (\n\t"os"'));
  empty('cmd/server/server.go', source => source.replace('server.Config.Server.Open = open',
    'rootPath := strings.TrimSuffix(os.Getenv("CI_ROOT_PATH"), "/")\n\tserver.Config.Server.RootPath = rootPath\n\tserver.Config.Server.Open = open')
    .replace('import (', 'import (\n\t"os"\n\t"strings"'));
  // A prefix concatenated with constants keeps the constant segments.
  edit('server/router/router.go', source => source.replace('e.Group(server.Config.Server.RootPath)', 'e.Group(server.Config.Server.RootPath + "/v2")'));
  assert.match(query('GET /v2/api/user/repos'), /^# route: server\/router\/api.go:17 GET \/v2\/api\/user\/repos$/m);
  restore('server/router/router.go');
  // An unknown piece inside a segment never becomes a literal that matches nothing.
  edit('server/router/router.go', source => source.replace('e.Group(server.Config.Server.RootPath)', 'e.Group("/v" + os.Getenv("CI_API_VERSION"))')
    .replace('import (', 'import (\n\t"os"'));
  const unknown = query('GET /v2/api/user/repos');
  assert.match(unknown, /^# route: server\/router\/api.go:17 GET \/<\?>\/api\/user\/repos$/m, unknown);
  assert.match(unknown, /^# partial: prefix unresolved \(server\/router\/router.go:\d+\)$/m, unknown);
});

test('Gin names why a cobra CLI app registers no route, and prefers the default command between engines', t => {
  const { query, edit, cwd } = wasmProject(t, 'gin-ci-server');
  const original = file => fs.readFileSync(path.join(__dirname, 'fixtures/gin-ci-server', file), 'utf8');
  const restore = file => fs.writeFileSync(path.join(cwd, file), original(file));
  const missing = (reason, file) => {
    const output = query('GET /api/user/repos');
    // The loader is still followed, without its caller: its spread middleware is unknown and the answer partial.
    assert.match(output, /^# partial: entry unresolved: router.Load followed without a caller from main \(server\/router\/router.go:16\)$/m, output);
    assert.match(output, /^# partial: handler spread unresolved \(server\/router\/router.go:25\)$/m, output);
    assert.match(output, reason, output);
    assert.doesNotMatch(output, /^# complete/m, output);
    restore(file);
  };
  // The command tree escapes to a library call that may add commands.
  edit('cmd/server/main.go', source => source.replace('\tif err := app.Execute', '\tplugins.Register(app)\n\tif err := app.Execute')
    .replace('import (', 'import (\n\t"example.org/plugins"'));
  missing(/# partial: cobra command selection unresolved: command tree or hooks unresolved \(cmd\/server\/main.go:\d+\)/, 'cmd/server/main.go');

  // A subcommand serving its own engine: the root action runs without arguments and is preferred.
  edit('cmd/server/ping.go', source => source.replace('func ping(cmd *cobra.Command, args []string) error {',
    'func ping(cmd *cobra.Command, args []string) error {\n\tr := gin.New()\n\tr.GET("/healthz", func(*gin.Context) {})\n\tgo r.Run(":9000")')
    .replace('import (', 'import (\n\t"github.com/gin-gonic/gin"'));
  const health = query('GET /healthz');
  assert.match(health, /^# route: server\/router\/router.go:35 GET \/healthz$/m, health);
  assert.match(health, /^# partial: routes of 2 CLI commands match; shown for the default command \("ping" not shown\) \(cmd\/server\/main.go:17\)$/m, health);
  assert.match(health, /^# partial: cobra command selection unresolved: 2 commands may register routes \(cmd\/server\/main.go:17\)$/m, health);
  assert.doesNotMatch(health, /^# complete/m);
  // Routes only one command registers are still partial: which command runs depends on os.Args.
  assert.match(query('GET /api/user/repos'), /^# partial: cobra command selection unresolved: 2 commands may register routes/m);
});

test('Gin follows routers injected by a generated wire injector and prefers the server command between engines', t => {
  const { query } = wasmProject(t, 'gin-qa-wire');
  const question = query('GET /api/v1/question/info');
  golden('gin-qa-wire-question', question);
  const names = output => [...output.matchAll(/^\d+ \S+ [a-z-]+ (\S+)/gm)].map(match => match[1]);
  assert.deepEqual(names(question), ['gin.Recovery()', 'middleware.ExtractAndSetAcceptLanguage', 'AuthUserMiddleware.Auth()',
    'AuthUserMiddleware.EjectUserBySiteInfo()']);
  assert.match(question, /^handler internal\/controller\/controller.go:\d+ QuestionController.GetQuestion$/m);
  // The generated injector (wire_gen.go, !wireinject) is followed, not the wire.Build template, and provider sets are
  // declarations only.
  assert.match(question, /server\.NewHTTPServer\(\.\.\.\) at cmd\/wire_gen.go:\d+ > apiRouter\.RegisterUnAuthAPIRouter\(unAuthV1\)/);
  assert.doesNotMatch(question, /wire\.NewSet|wire\.Build/);
  const create = query('POST /api/v1/question');
  assert.deepEqual(names(create), ['gin.Recovery()', 'middleware.ExtractAndSetAcceptLanguage', 'AuthUserMiddleware.MustAuthAndAccountAvailable()']);
  for (const output of [question, create]) {
    assert.deepEqual(output.match(/^# partial: .*/gm), [
      '# partial: cobra command selection unresolved: 2 commands may register routes (cmd/command.go:49)',
      '# partial: prefix unresolved: uiConf.BaseURL; matched as an optional prefix (internal/base/server/http.go:33)']);
  }
  // Both engines serve /healthz: the run command's engine answers, partial.
  const health = query('GET /healthz');
  golden('gin-qa-wire-healthz', health);
  assert.match(health, /^# partial: routes of 2 CLI commands match; shown for the server command "run" \("init" not shown\) \(cmd\/command.go:49\)$/m);
  // The setup wizard's routes come from the init command only.
  const install = query('POST /installation/init');
  assert.match(install, /^# route: internal\/install\/install_server.go:\d+ POST \/installation\/init$/m);
  assert.match(install, /cobra "init" Run/);
  assert.match(install, /^# partial: cobra command selection unresolved: 2 commands may register routes/m);
});

test('Gin resolves injected router methods by their static type and keeps commands without preference ambiguous', t => {
  const { query, edit, cwd } = wasmProject(t, 'gin-qa-wire');
  const original = file => fs.readFileSync(path.join(__dirname, 'fixtures/gin-qa-wire', file), 'utf8');
  const restore = file => fs.writeFileSync(path.join(cwd, file), original(file));
  // A router built by a library provider: the parameter's declared type names the methods.
  edit('cmd/wire_gen.go', source => source.replace('answerAPIRouter := router.NewAPIRouter(questionController, userController, adminController)',
    'answerAPIRouter := appkit.Provide(router.NewAPIRouter, questionController, userController, adminController)'));
  const provided = query('GET /api/v1/question/info');
  assert.match(provided, /^handler internal\/controller\/controller.go:\d+ QuestionController.GetQuestion$/m, provided);
  assert.match(provided, /^\d+ \S+ group-middleware AuthUserMiddleware.EjectUserBySiteInfo\(\) /m, provided);
  restore('cmd/wire_gen.go');
  // No main reaches the server: NewHTTPServer is followed as a router factory with typed parameters.
  fs.rmSync(path.join(cwd, 'cmd/qa'), { recursive: true });
  const factory = query('POST /api/v1/question');
  assert.match(factory, /^handler internal\/controller\/controller.go:\d+ QuestionController.AddQuestion$/m, factory);
  assert.match(factory, /^\d+ \S+ group-middleware AuthUserMiddleware.MustAuthAndAccountAvailable\(\) /m, factory);
  assert.doesNotMatch(factory, /^# complete/m);
  fs.mkdirSync(path.join(cwd, 'cmd/qa'));
  restore('cmd/qa/main.go');
  // Neither command is the default or named like a server command: the answer lists both.
  edit('cmd/command.go', source => source.replace('Use:   "run"', 'Use:   "up"'));
  const health = query('GET /healthz');
  assert.match(health, /^# ambiguous wrappers GET \/healthz : 2 results/m, health);
  assert.match(health, /^route internal\/base\/server\/http.go:29 GET \/healthz \(command "up"\)$/m, health);
  assert.match(health, /^route internal\/install\/install_server.go:13 GET \/healthz \(command "init"\)$/m, health);
  restore('cmd/command.go');
  // A runnable root command is the default.
  edit('cmd/command.go', source => source.replace('Long:  "Q&A community server. Run `qa init` once, then `qa run`.",',
    'Long:  "Q&A community server.",\n\t\tRun:   func(_ *cobra.Command, _ []string) { runApp() },').replace('Use:   "run"', 'Use:   "up"'));
  assert.match(query('GET /healthz'), /^# partial: routes of 3 CLI commands match; shown for the default command \("init", "up" not shown\)/m);
});

test('Gin names the receiver or prefix it gave up on when no route matches', t => {
  const header = 'package main\nimport "github.com/gin-gonic/gin"\nfunc Endpoint(c *gin.Context) {}\n';
  // A router method called through an interface: the call is named.
  const iface = goProject(t, header.replace('import "github.com/gin-gonic/gin"', 'import (\n\t"example.org/plugins"\n\t"github.com/gin-gonic/gin"\n)') + 'type Registrar interface { Register(*gin.RouterGroup) }\n' +
    'type api struct{}\nfunc (api) Register(g *gin.RouterGroup) { g.GET("/x", Endpoint) }\n' +
    'func main() { r := gin.New(); var reg Registrar = plugins.Load(); reg.Register(r.Group("/api")); r.Run() }\n')('GET /api/x');
  assert.match(iface, /: 0 results/, iface);
  assert.match(iface, /^# partial: unresolved registration call reg.Register \(main.go:\d+\)$/m, iface);
  // A path computed by a call: the unresolved prefix is named.
  const computed = goProject(t, 'package main\nimport (\n\t"os"\n\t"github.com/gin-gonic/gin"\n)\nfunc Endpoint(c *gin.Context) {}\n' +
    'func main() { r := gin.New(); g := r.Group(os.Getenv("P") + "v1"); g.GET("/x", Endpoint); r.Run() }\n')('GET /apiv1/y');
  assert.match(computed, /: 0 results/, computed);
  assert.match(computed, /^# partial: prefix os.Getenv\("P"\) \+ "v1" unresolved \(main.go:\d+\)$/m, computed);
  // A server function main never calls.
  const unreached = goProject(t, header + 'func serve() { r := gin.New(); r.GET("/x", Endpoint); r.Run() }\nfunc main() {}\n')('GET /x');
  assert.match(unreached, /^# partial: no Gin route registration reached from main.go \(main.go:\d+\)$/m, unreached);
  // A cobra flag declared with an empty default.
  const flagged = goProject(t, 'package main\nimport (\n\t"github.com/gin-gonic/gin"\n\t"github.com/spf13/cobra"\n)\n' +
    'var Settings struct { Prefix string }\nfunc Endpoint(c *gin.Context) {}\n' +
    'var root = &cobra.Command{Use: "app", Run: func(*cobra.Command, []string) { r := gin.New(); g := r.Group(Settings.Prefix); g.GET("/x", Endpoint); r.Run() }}\n' +
    'func main() { root.Flags().StringVar(&Settings.Prefix, "prefix", "", "path prefix"); root.Execute() }\n')('GET /x');
  assert.match(flagged, /^# route: main.go:\d+ GET \/x$/m, flagged);
  assert.match(flagged, /^# partial: config prefix Settings.Prefix matched at its default "" \(flags or environment can set it\)/m, flagged);
});

function goProject(t, main, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-go-inline-'));
  const cwd = path.join(root, 'app');
  fs.mkdirSync(cwd);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'go.mod'), 'module example.com/app\n\ngo 1.22\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.10.0\n' +
    '\tgithub.com/spf13/cobra v1.8.1\n)\n');
  fs.writeFileSync(path.join(cwd, 'main.go'), main);
  for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(cwd, file), source);
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
  return (target, ...options) => execFileSync(process.execPath, [cli, 'query', 'wrappers', target, ...options], { cwd, env, encoding: 'utf8' });
}

test('Gin chains over the row limit elide middle layers and keep the route, the last layers and the handler', t => {
  const names = Array.from({ length: 14 }, (_, index) => `Layer${index + 1}`);
  const query = goProject(t, 'package main\n\nimport "github.com/gin-gonic/gin"\n\n' +
    names.map(name => `func ${name}(c *gin.Context) {}\n`).join('') + 'func h(c *gin.Context) {}\n\n' +
    'func main() {\n\tr := gin.New()\n' + names.map(name => `\tr.Use(${name})\n`).join('') + '\tr.GET("/x", h)\n\tr.Run()\n}\n');
  const full = query('GET /x');
  assert.equal(full.split('\n').filter(line => /^\d+ /.test(line)).length, 14, full);
  assert.doesNotMatch(full, /showing|# elided|# more/, full);
  const limited = query('GET /x', '--limit', '8');
  const lines = limited.split('\n');
  assert.match(limited, /^# wrappers GET \/x : 14 layers, 1 files, showing 7 of 14 layers /m, limited);
  assert.match(limited, /^# route: main\.go:\d+ GET \/x$/m, limited);
  assert.match(limited, /^# framework: gin /m, limited);
  assert.deepEqual(lines.filter(line => /^\d+ |^# elided|^handler /.test(line)).map(line => /^\d/.test(line) ? line.split(' ')[3] : line),
    ['Layer1', 'Layer2', '# elided: 7 rows between #2 and #10', 'Layer10', 'Layer11', 'Layer12', 'Layer13', 'Layer14', 'handler main.go:19 h'], limited);
  assert.match(limited, /^# more: 7 \(try .* --limit 15 /m, limited);
  assert.match(limited, /^# partial: output truncated/m, limited);

  // Long rows over the output byte cap but within the row cap: every row is listed.
  const layer = index => `Layer${index + 1}RecordsEveryRequestForTheAuditTrailOfTheService`;
  const chain = count => goProject(t, 'package main\n\nimport "github.com/gin-gonic/gin"\n\n' +
    Array.from({ length: count }, (_, index) => `func ${layer(index)}(c *gin.Context) {}\n`).join('') + 'func h(c *gin.Context) {}\n\n' +
    'func main() {\n\tr := gin.New()\n' + Array.from({ length: count }, (_, index) => `\tr.Use(${layer(index)})\n`).join('') +
    '\tr.GET("/x", h)\n\tr.Run()\n}\n');
  const long = chain(50)('GET /x');
  assert.ok(Buffer.byteLength(long) > 6000, long);
  assert.equal(long.split('\n').filter(line => /^\d+ /.test(line)).length, 50, long);
  assert.doesNotMatch(long, /showing|^# elided|^# more/m, long);
  // Over the hard row cap: middle rows are elided, the counts and the marker stay truthful.
  const wide = chain(70)('GET /x');
  const shown = wide.split('\n').filter(line => /^\d+ /.test(line));
  const [, count, before, after] = /^# elided: (\d+) rows between #(\d+) and #(\d+)$/m.exec(wide) ?? [];
  assert.ok(count, wide);
  assert.ok(shown.length < 60, wide);
  assert.match(wide, new RegExp(`^# wrappers GET /x : 70 layers, 1 files, showing ${shown.length} of 70 layers `, 'm'), wide);
  assert.equal(Number(count), 70 - shown.length, wide);
  assert.equal(Number(after) - Number(before) - 1, Number(count), wide);
  assert.match(shown.at(-1), /^70 .* Layer70Records/, wide);
  assert.match(wide, /^# route: main\.go:\d+ GET \/x$/m, wide);
  assert.match(wide, /^handler main\.go:\d+ h$/m, wide);
  assert.match(wide, new RegExp(`^# more: ${count} \\(try .* --limit 71 `, 'm'), wide);
});

// A chain whose notes overflow the output cap: every layer row and the handler stay, the notes not tied to the route
// are folded into one count line, the notes on the route and the verdict stay, and --all lists every note.
function assertNotesFolded(output, all, { layers, handler, kind, count, kept, verdict }) {
  const rows = output.split('\n').filter(line => /^\d+ /.test(line));
  assert.deepEqual(rows.map(line => Number(line.split(' ')[0])), Array.from({ length: layers }, (_, index) => index + 1), output);
  assert.match(output, new RegExp(`^handler ${handler}$`, 'm'), output);
  assert.doesNotMatch(output, /showing|^# elided|^# more|^\d+-\d+ /m, output);
  assert.deepEqual(output.match(/^# partial: \d+ more notes? .*$/gm),
    [`# partial: ${count} more notes not tied to this route (${count} ${kind}; use --all to list)`], output);
  assert.equal(output.split('\n').filter(line => line.startsWith(`# partial: ${kind} (`)).length, kept.length, output);
  for (const note of kept) assert.match(output, note, output);
  assert.match(output.trimEnd().split('\n').at(-1), new RegExp(`^# partial: output truncated; ${verdict}`), output);
  assert.ok(Buffer.byteLength(output) <= 6100, output);
  assert.equal(all.split('\n').filter(line => /^\d+ /.test(line)).length, layers, all);
  // The tied note named by the verdict line is listed there, not as a note.
  assert.equal(all.split('\n').filter(line => line.startsWith(`# partial: ${kind} (`)).length, count + kept.length + 1, all);
  assert.doesNotMatch(all, /more notes? not tied|output truncated/, all);
}

test('Gin chains keep every layer row and fold the notes not tied to the route when notes overflow the output cap', t => {
  const names = ['Recovery', 'Metrics', 'RequestID', 'Locale', 'Session', 'CSRF', 'Throttle', 'Audit', 'Cors', 'Secure', 'Gzip'];
  // A closure handed down twelve calls: the registration inside is past the call depth.
  const deep = (prefix, body) => Array.from({ length: 11 }, (_, index) =>
    `func ${prefix}${index + 1}(cb func()) { ${prefix}${index + 2}(cb) }\n`).join('') + `func ${prefix}12(cb func()) { cb() }\n` +
    `func ${prefix}Register(r *gin.Engine) {\n\t${prefix}1(func() { ${body} })\n}\n`;
  const files = Object.fromEntries(Array.from({ length: 43 }, (_, index) => [
    `internal_web_service_inbound_traffic_component_${index}_registration.go`,
    `package main\n\nimport "github.com/gin-gonic/gin"\n\nfunc h${index}(c *gin.Context) {}\n` +
    deep(`area${index}f`, `r.Group("/area${index}").GET("/x", h${index})`)
  ]));
  const query = goProject(t, 'package main\n\nimport "github.com/gin-gonic/gin"\n\n' +
    names.map(name => `func ${name}(c *gin.Context) {}\n`).join('') +
    'func MaxBody(n int) gin.HandlerFunc { return func(c *gin.Context) {} }\nfunc login(c *gin.Context) {}\n' +
    deep('admin', 'r.Group("/admin").GET("/x", login)') + deep('ops', 'r.Group("/ops").GET("/x", login)') +
    '\nfunc main() {\n\tr := gin.New()\n\tr.Use(gin.Logger())\n' + names.slice(0, 9).map(name => `\tr.Use(${name})\n`).join('') +
    '\tg := r.Group("/web")\n\tg.Use(Secure, Gzip)\n\tg.POST("/login", MaxBody(16<<10), login)\n' +
    Array.from({ length: 43 }, (_, index) => `\tarea${index}fRegister(r)\n`).join('') +
    '\tadminRegister(r)\n\topsRegister(r)\n\tr.Run()\n}\n', files);
  const output = query('POST /web/login');
  assert.match(output, /^# wrappers POST \/web\/login : 13 layers, 1 files \(/m, output);
  assert.match(output, /^# route: main\.go:\d+ POST \/web\/login\n# framework: gin /m, output);
  assert.match(output, /^1 main\.go:\d+ engine-middleware gin\.Logger\(\) .*\n(?:.*\n){11}13 main\.go:\d+ route-middleware MaxBody\(16<<10\) /m, output);
  assertNotesFolded(output, query('POST /web/login', '--all'), {
    layers: 13, handler: 'main\\.go:\\d+ login', kind: 'Gin registration call depth exceeded', count: 43,
    kept: [/^# partial: Gin registration call depth exceeded \(main\.go:\d+\)$/m],
    verdict: 'Gin registration call depth exceeded \\(main\\.go:\\d+\\)'
  });
});

test('FastAPI chains keep every layer row, security scheme params unfolded, when unrelated notes overflow the output cap', t => {
  const { run, cwd, edit } = wasmProject(t, 'fastapi-many-layers');
  const server = 'service/gateway_proxy/proxy_server.py';
  const dropped = ['ForwardedProxyHeaders', 'PrometheusRequestMetrics', 'SessionActivityRefresh', 'FeatureFlagEvaluation',
    'OpenTelemetryRequestLifecycle', 'StrictTransportSecurityHeaders'];
  fs.mkdirSync(path.join(cwd, 'service/gateway_proxy/routers'));
  fs.writeFileSync(path.join(cwd, 'service/gateway_proxy/routers/__init__.py'), '');
  for (let index = 0; index < 38; index++) {
    fs.writeFileSync(path.join(cwd, `service/gateway_proxy/routers/partner_integration_area_${index}_endpoints.py`),
      `from fastapi import APIRouter\n\nfrom partner_plugins import load_router\n\nrouter = APIRouter()\n` +
      `router.include_router(load_router("area_${index}"))\n`);
  }
  edit(server, source => dropped.reduce((text, name) => text.replace(`app.add_middleware(${name}Middleware)\n`, ''), source)
    .replace('from .tracing import span_wrapper\n', 'from .tracing import span_wrapper\nfrom partner_plugins import load_router\n' +
      Array.from({ length: 38 }, (_, index) => `from .routers import partner_integration_area_${index}_endpoints\n`).join('')) +
    Array.from({ length: 38 }, (_, index) =>
      `app.include_router(partner_integration_area_${index}_endpoints.router, prefix="/area${index}")\n`).join('') +
    'app.include_router(load_router("core"))\napp.include_router(load_router("admin"))\n');
  const query = (...options) => run('query', 'wrappers', 'GET /v1/models', ...options);
  const output = query();
  assert.match(output, /^# wrappers GET \/v1\/models : 22 layers, \d+ files \(/m, output);
  assert.match(output, /^# route: service\/gateway_proxy\/proxy_server\.py:\d+ GET \/v1\/models$/m, output);
  assert.equal(output.split('\n').filter(line => / dependency APIKeyHeader\(/.test(line)).length, 6, output);
  assertNotesFolded(output, query('--all'), {
    layers: 22, handler: 'service/gateway_proxy/proxy_server\\.py:\\d+ model_list', kind: 'included router unresolved', count: 38,
    kept: [/^# partial: included router unresolved \(service\/gateway_proxy\/proxy_server\.py:\d+\)$/m],
    verdict: 'included router unresolved \\(service/gateway_proxy/proxy_server\\.py:\\d+\\)'
  });
  // Still over the cap with every note folded: the security scheme params fold into one row before any row is elided.
  const limited = query('--limit', '18');
  assert.match(limited, /^15-20 \S+ dependency APIKeyHeader x6 \(security schemes of user_api_key_auth: /m, limited);
  assert.doesNotMatch(limited, /^# elided/m, limited);
});

test('FastAPI chains below the row cap print every param row and fold the cached notes when notes overflow the output cap', t => {
  // Fifteen app middleware, a route dependency with six module-level security schemes as params, a decorated endpoint
  // reusing five of them (cached), and forty unresolved router registrations elsewhere in the app. Before, the six
  // param rows were folded into one to fit the output bytes.
  const { run, cwd, edit } = wasmProject(t, 'fastapi-many-layers');
  const server = 'service/gateway_proxy/proxy_server.py';
  const removed = ['ForwardedProxyHeaders', 'PrometheusRequestMetrics', 'SessionActivityRefresh', 'FeatureFlagEvaluation',
    'OpenTelemetryRequestLifecycle'];
  fs.mkdirSync(path.join(cwd, 'service/gateway_proxy/routers'));
  fs.writeFileSync(path.join(cwd, 'service/gateway_proxy/routers/__init__.py'), '');
  for (let index = 0; index < 40; index++) {
    fs.writeFileSync(path.join(cwd, `service/gateway_proxy/routers/partner_integration_area_${index}_endpoints.py`),
      `from fastapi import APIRouter\n\nfrom partner_plugins import load_router\n\nrouter = APIRouter()\n` +
      `router.include_router(load_router("area_${index}"))\n`);
  }
  edit(server, source => removed.reduce((text, name) => text.replace(`app.add_middleware(${name}Middleware)\n`, ''), source)
    .replace('from fastapi import APIRouter, Depends, FastAPI\n', 'from fastapi import APIRouter, Depends, FastAPI, Security\n')
    .replace('from .auth.user_api_key_authentication import user_api_key_auth\n', 'from .auth.user_api_key_authentication import (\n' +
      '    anthropic_api_key_header, api_key_header, apim_header, azure_api_key_header, google_key_header, user_api_key_auth,\n)\n')
    .replace('async def model_list():', 'async def model_list(\n' +
      '    a: str = Security(api_key_header), b: str = Security(azure_api_key_header), c: str = Security(anthropic_api_key_header),\n' +
      '    d: str = Security(google_key_header), e: str = Security(apim_header),\n):')
    .replace('from .tracing import span_wrapper\n', 'from .tracing import span_wrapper\nfrom partner_plugins import load_router\n' +
      Array.from({ length: 40 }, (_, index) => `from .routers import partner_integration_area_${index}_endpoints\n`).join('')) +
    Array.from({ length: 40 }, (_, index) =>
      `app.include_router(partner_integration_area_${index}_endpoints.router, prefix="/area${index}")\n`).join(''));
  // Long multi-line scheme expressions: the rows alone pass the output byte cap once the notes are folded.
  edit('service/gateway_proxy/auth/user_api_key_authentication.py', source => source.replace(/APIKeyHeader\(name="([^"]+)", auto_error=False\)/g,
    (_, name) => `APIKeyHeader(\n    name="${name}",\n    auto_error=False,\n    description="Bearer token or virtual key accepted by ` +
      'the gateway proxy for every authenticated route; send it as the bearer value in the header named here, or in one of the ' +
      'provider specific headers",\n)'));
  const query = (...options) => run('query', 'wrappers', 'GET /v1/models', ...options);
  const output = query();
  const rows = output.split('\n');
  const [, total, shown] = /^# wrappers GET \/v1\/models : (\d+) layers, \d+ files(?:, showing (\d+) of \d+ layers)? \(/m.exec(output) ?? [];
  assert.equal(total, '23', output);
  assert.ok(shown === undefined || shown === total, output);
  assert.match(output, /^# route: service\/gateway_proxy\/proxy_server\.py:\d+ GET \/v1\/models$/m, output);
  assert.deepEqual(rows.filter(line => /^\d+ /.test(line)).map(line => Number(line.split(' ')[0])),
    Array.from({ length: 23 }, (_, index) => index + 1), output);
  assert.equal(rows.filter(line => / middleware \S+Middleware \[app; add_middleware;/.test(line)).length, 15, output);
  assert.deepEqual(rows.filter(line => / dependency APIKeyHeader\(/.test(line)).map(line => Number(line.split(' ')[0])),
    [16, 17, 18, 19, 20, 21], output);
  assert.match(output, /^22 \S+ dependency user_api_key_auth \[route; .*\n23 \S+ route-middleware decorator wrapper wrapper .*\nhandler service\/gateway_proxy\/proxy_server\.py:\d+ model_list$/m, output);
  assert.doesNotMatch(output, /^\d+-\d+ |^# elided|^# more/m, output);
  assert.deepEqual(output.match(/^# cached: .*$/gm), ['# cached: 5 reused expressions (use --all to list)'], output);
  assert.match(output, /^# partial: \d+ more notes .*\(use --all to list\)$/m, output);
  const all = query('--all');
  assert.equal(all.split('\n').filter(line => /^# cached: APIKeyHeader\( name=/.test(line)).length, 5, all);
  assert.equal(all.split('\n').filter(line => /^\d+ /.test(line)).length, 23, all);
});

test('Nest chains keep every layer row and fold the notes not tied to the route when notes overflow the output cap', t => {
  const { cwd, run } = project(t);
  const folder = 'features/partner-integrations/inbound-traffic-adapters/regional-edge-gateways';
  fs.mkdirSync(path.join(cwd, folder), { recursive: true });
  const modules = Array.from({ length: 30 }, (_, index) => `PartnerIntegrationArea${index}Module`);
  modules.forEach((name, index) => fs.writeFileSync(path.join(cwd, folder, `partner-integration-area-${index}-registration.module.ts`),
    `import { Module } from '@nestjs/common';\nimport { loadPartnerModules } from 'partner-plugins';\n\n` +
    `@Module({ imports: loadPartnerModules('area-${index}') })\nexport class ${name} {}\n`));
  const passes = (names, body) => names.map(name => `class ${name} ${body}\n`).join('');
  fs.writeFileSync(path.join(cwd, 'main.ts'), `import { Controller, MiddlewareConsumer, Module, NestModule, Post, UseGuards, UseInterceptors } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR, NestFactory } from '@nestjs/core';
import { loadPartnerModules } from 'partner-plugins';
${modules.map((name, index) => `import { ${name} } from './${folder}/partner-integration-area-${index}-registration.module';\n`).join('')}
${passes(['RequestIdMiddleware', 'CorsMiddleware', 'LocaleMiddleware'], '{ use(req: unknown, res: unknown, next: () => void) { next(); } }')}
${passes(['SessionGuard', 'ThrottleGuard', 'CsrfGuard', 'RolesGuard', 'TenantGuard', 'AuditInterceptor', 'TimingInterceptor', 'CacheInterceptor', 'EnvelopeInterceptor'], '{}')}
@Module({ imports: loadPartnerModules('core') })
class CoreModule {}

@Controller('web')
@UseGuards(CsrfGuard, RolesGuard, TenantGuard)
@UseInterceptors(CacheInterceptor)
class IndexController {
  @Post('login')
  @UseInterceptors(EnvelopeInterceptor)
  login() {}
}

@Module({
  imports: [CoreModule, ${modules.join(', ')}],
  controllers: [IndexController],
  providers: [{ provide: APP_GUARD, useClass: ThrottleGuard }, { provide: APP_INTERCEPTOR, useClass: TimingInterceptor }]
})
class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestIdMiddleware, CorsMiddleware, LocaleMiddleware).forRoutes('*');
  }
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.useGlobalGuards(new SessionGuard());
  app.useGlobalInterceptors(new AuditInterceptor());
  await app.listen(3000);
}
bootstrap();
`);
  const query = (...options) => run('query', 'wrappers', 'POST /web/login', ...options);
  const output = query();
  assert.match(output, /^# wrappers POST \/web\/login : 12 layers, 1 files \(/m, output);
  assert.match(output, /^12 main\.ts:\d+ interceptor EnvelopeInterceptor \[method; /m, output);
  assertNotesFolded(output, query('--all'), {
    layers: 12, handler: 'main\\.ts:\\d+ IndexController\\.login', kind: 'module imports unresolved', count: 30,
    kept: [], verdict: 'module imports unresolved \\(main\\.ts:\\d+\\)'
  });
});

test('Gin applies direct writes of a router handler list in program order with Use', t => {
  const query = goProject(t, 'package main\n\nimport (\n\t"slices"\n\n\t"github.com/acme/lib"\n\t"github.com/gin-gonic/gin"\n)\n\n' +
    'func A(c *gin.Context) {}\nfunc B(c *gin.Context) {}\nfunc C(c *gin.Context) {}\nfunc D(c *gin.Context) {}\n' +
    'func Logger(c *gin.Context) {}\nfunc h(c *gin.Context) {}\nfunc idx() int { return lib.N() }\n\n' +
    'func setup() {\n\te := lib.Engine()\n\te.Handlers[2] = Logger\n}\n\n' +
    'func main() {\n\tr := gin.New()\n\tr.Use(A)\n\tr.Handlers = append(r.Handlers, B)\n\tr.GET("/ab", h)\n' +
    '\tr.Handlers[0] = C\n\tr.GET("/cb", h)\n\tr.Handlers = append([]gin.HandlerFunc{D}, r.Handlers...)\n' +
    '\tr.Handlers = slices.Insert(r.Handlers, 1, A)\n\tr.Handlers = r.Handlers[:3]\n\tr.GET("/dac", h)\n\tr.Run()\n' +
    '\tsetup()\n\te := lib.Engine()\n\te.Use(A)\n\te.GET("/lib", h)\n' +
    '\tu := gin.New()\n\tu.Use(A)\n\tu.Handlers[idx()] = B\n\tu.GET("/unresolved", h)\n\tu.Run()\n}\n');
  const chain = output => output.split('\n').filter(line => /^\d+ /.test(line)).map(line => line.split(' ')[3]).join(',');
  const ab = query('GET /ab');
  assert.equal(chain(ab), 'A,B', ab);
  assert.match(ab, /^2 main.go:\d+ engine-middleware B \[app; r.Handlers; def main.go:\d+\]$/m, ab);
  assert.match(ab, /^# complete: indexed backend chains/m, ab);
  assert.equal(chain(query('GET /cb')), 'C,B');
  const dac = query('GET /dac');
  assert.equal(chain(dac), 'D,A,C', dac);
  assert.match(dac, /^# complete: indexed backend chains/m, dac);
  // A library engine: its own entries are not shown, the written handler precedes every analyzed entry.
  const library = query('GET /lib');
  assert.equal(chain(library), 'Logger,A', library);
  assert.match(library, /^# partial: handler list written at main.go:20: library prefix unknown/m, library);
  assert.doesNotMatch(library, /^# complete/m, library);
  const unresolved = query('GET /unresolved');
  assert.equal(chain(unresolved), 'A', unresolved);
  assert.match(unresolved, /^# partial: Gin handler slice mutation unresolved/m, unresolved);
  assert.doesNotMatch(unresolved, /^# complete/m, unresolved);
});

test('Gin leaves positional handler list writes unresolved after conditional entries or unmodelled writes', t => {
  const query = goProject(t, 'package main\n\nimport (\n\t"os"\n\t"slices"\n\n\t"github.com/gin-gonic/gin"\n)\n\n' +
    'func A(c *gin.Context) {}\nfunc B(c *gin.Context) {}\nfunc C(c *gin.Context) {}\nfunc R(c *gin.Context) {}\nfunc h(c *gin.Context) {}\n\n' +
    // An environment-switched Use in a helper: the runtime position of R is unknown.
    'func newEngine() *gin.Engine {\n\tr := gin.New()\n\tif os.Getenv("DEBUG") != "" {\n\t\tr.Use(A)\n\t}\n\tr.Use(R)\n\treturn r\n}\n\n' +
    'func main() {\n\tr := newEngine()\n\tr.Handlers[0] = C\n\tr.GET("/gated", h)\n\tr.Run()\n' +
    // if/else alternatives: both are shown, but only one is in the runtime list.
    '\te := gin.New()\n\tif os.Getenv("APP_ENV") == "production" {\n\t\te.Use(A)\n\t} else {\n\t\te.Use(B)\n\t}\n\te.Use(R)\n' +
    '\te.Handlers = slices.Insert(e.Handlers, 1, C)\n\te.GET("/alt", h)\n\te.Run()\n' +
    // An unmodelled write (slices.Delete) leaves later positions unknown.
    '\td := gin.New()\n\td.Use(A, R)\n\td.Handlers = slices.Delete(d.Handlers, 0, 1)\n\td.Handlers = slices.Insert(d.Handlers, 1, C)\n' +
    '\td.GET("/deleted", h)\n\td.Run()\n}\n');
  for (const path of ['/gated', '/alt', '/deleted']) {
    const output = query(`GET ${path}`);
    assert.match(output, /^# partial: Gin handler slice mutation unresolved/m, output);
    assert.doesNotMatch(output, /^# complete/m, output);
  }
});

test('Gin leaves handler list writes unresolved after entries or writes that may not run', t => {
  const query = goProject(t, 'package main\n\nimport (\n\t"os"\n\t"slices"\n\n\t"github.com/gin-gonic/gin"\n)\n\n' +
    'func A(c *gin.Context) {}\nfunc B(c *gin.Context) {}\nfunc C(c *gin.Context) {}\nfunc h(c *gin.Context) {}\n\n' +
    // An early return in a helper: A may be missing, so position 0 or 1 is unknown.
    'func registerDebug(r *gin.Engine) {\n\tif os.Getenv("DEBUG") == "" {\n\t\treturn\n\t}\n\tr.Use(A)\n}\n\n' +
    // A whole-list write after an early return may not run: gin.Default's entries may stay.
    'func raw(r *gin.Engine) {\n\tif os.Getenv("RAW") == "" {\n\t\treturn\n\t}\n\tr.Handlers = nil\n}\n\n' +
    'func main() {\n\tr := gin.New()\n\tregisterDebug(r)\n\tr.Use(B)\n\tr.Handlers[0] = C\n\tr.GET("/index", h)\n' +
    '\ti := gin.New()\n\tregisterDebug(i)\n\ti.Use(B)\n\ti.Handlers = slices.Insert(i.Handlers, 1, C)\n\ti.GET("/insert", h)\n' +
    '\td := gin.Default()\n\traw(d)\n\td.GET("/raw", h)\n' +
    // Writes in a go or defer statement do not run at that point.
    '\tg := gin.New()\n\tg.Use(A)\n\tgo func() { g.Handlers = nil }()\n\tg.GET("/go", h)\n' +
    '\tf := gin.New()\n\tf.Use(A)\n\tdefer func() { f.Handlers = nil }()\n\tf.GET("/defer", h)\n' +
    '\tr.Run()\n}\n');
  for (const path of ['/index', '/insert', '/raw', '/go', '/defer']) {
    const output = query(`GET ${path}`);
    assert.match(output, /^# partial: Gin handler slice mutation unresolved/m, output);
    assert.doesNotMatch(output, /^# complete/m, output);
  }
});

test('Gin keeps handler list writes from build-constrained files partial', t => {
  const query = goProject(t, 'package main\n\nimport "github.com/gin-gonic/gin"\n\nvar r = gin.New()\n\n' +
    'func A(c *gin.Context) {}\nfunc C(c *gin.Context) {}\nfunc h(c *gin.Context) {}\n\n' +
    'func main() {\n\tr.Use(A)\n\tr.Handlers[0] = C\n\tr.GET("/users", h)\n\tr.Run()\n}\n', {
    'debug.go': '//go:build debug\n\npackage main\n\nimport "github.com/gin-gonic/gin"\n\nfunc Debug(c *gin.Context) {}\n\n' +
      'func init() { r.Handlers = append(r.Handlers, Debug) }\n'
  });
  const output = query('GET /users');
  assert.match(output, /^# partial: Gin registration from build-constrained file debug.go/m, output);
  assert.match(output, /^# partial: Gin handler slice mutation unresolved/m, output);
  assert.doesNotMatch(output, /^# complete/m, output);
});

test('Gin places a guarded handler list entry replacement on a library engine ahead of later middleware', t => {
  const query = goProject(t, 'package main\n\nimport (\n\t"log"\n\t"reflect"\n\t"runtime"\n\t"strings"\n\n\t"github.com/acme/lib"\n\t"github.com/gin-gonic/gin"\n)\n\n' +
    'func A() gin.HandlerFunc { return func(c *gin.Context) {} }\nfunc B() gin.HandlerFunc { return func(c *gin.Context) {} }\nfunc h(c *gin.Context) {}\n\n' +
    // A helper handed the engine replaces the entry a predicate picks, in a range loop with an early return.
    'func replaceLogger(r *gin.Engine) bool {\n\tfor i, h := range r.Handlers {\n' +
    '\t\tif strings.HasPrefix(runtime.FuncForPC(reflect.ValueOf(h).Pointer()).Name(), "github.com/gin-gonic/gin.LoggerWithConfig.") {\n' +
    '\t\t\tr.Handlers[i] = AccessLogger(nil)\n\t\t\treturn true\n\t\t}\n\t}\n\treturn false\n}\n\n' +
    'func main() {\n\tr := lib.GetEngine()\n\tearly := r.Group("/early")\n\tif !replaceLogger(r) {\n\t\tlog.Println("no logger")\n\t}\n' +
    '\tr.GET("/healthz", h)\n\tr.Use(A())\n\tr.Use(B())\n\tr.GET("/users", h)\n\tearly.GET("/x", h)\n' +
    // Middleware appended before the write: the order relative to the written entry is unknown.
    '\te := lib.OtherEngine()\n\te.Use(A())\n\treplaceLogger(e)\n\te.Use(B())\n\te.GET("/late", h)\n\tr.Run()\n}\n', {
    'logs.go': 'package main\n\nimport "github.com/gin-gonic/gin"\n\nfunc AccessLogger(cfg any) gin.HandlerFunc {\n\treturn func(c *gin.Context) { c.Next() }\n}\n'
  });
  const layers = output => output.split('\n').filter(line => /^\d+ /.test(line));
  const chain = output => layers(output).map(line => line.split(' ')[3]).join(',');
  const replaced = /^# partial: handler list entry written at main.go:20 replaces a library-provided or unknown entry: library entries and slot unknown/m;
  for (const path of ['/healthz', '/users']) {
    const output = query(`GET ${path}`);
    assert.equal(chain(output), path === '/healthz' ? 'AccessLogger(nil)' : 'AccessLogger(nil),A(),B()', output);
    assert.match(output, /^1 main.go:20 engine-middleware AccessLogger\(nil\) \[app; r.Handlers; def logs.go:5\] \[cond\]$/m, output);
    assert.match(output, replaced, output);
    assert.doesNotMatch(output, /Gin handler slice mutation unresolved|\[unordered\]/, output);
    assert.doesNotMatch(output, /^# complete/m, output);
  }
  // A group created before the write keeps the list it copied.
  assert.equal(chain(query('GET /early/x')), '');
  const late = query('GET /late');
  assert.equal(chain(late), 'AccessLogger(nil),A(),B()', late);
  assert.match(late, /^1 main.go:20 engine-middleware AccessLogger\(nil\) \[app; r.Handlers; def logs.go:5\] \[cond\] \[unordered\]$/m, late);
  assert.match(late, /^2 main.go:\d+ engine-middleware A\(\) \[app; e.Use; def main.go:\d+\] \[unordered\]$/m, late);
  assert.match(late, /^3 main.go:\d+ engine-middleware B\(\) \[app; e.Use; def main.go:\d+\]$/m, late);
  assert.match(late, /^# partial: order of handler written at main.go:20 relative to earlier middleware unknown/m, late);
  assert.match(late, replaced, late);
  assert.doesNotMatch(late, /^# complete/m, late);
});

test('Gin follows function values handed to library code and anchors routers of unresolved origin', t => {
  const go = (imports, body) => goProject(t, `package main\n\nimport (\n${imports.map(path => `\t"${path}"\n`).join('')}\t"github.com/gin-gonic/gin"\n)\n\n` +
    'func h(c *gin.Context) { c.Status(204) }\n\n' + body);
  // The CLI only records the action; main serves after Run returns.
  const cli = go(['os', 'github.com/urfave/cli/v2'], 'var serveMode bool\n\nfunc serve(c *cli.Context) error { serveMode = true; return nil }\n\n' +
    'func startServer() { r := gin.New(); r.GET("/health", h); _ = r.Run() }\n\n' +
    'func main() {\n\tapp := &cli.App{Name: "app", Action: serve}\n\tif err := app.Run(os.Args); err != nil {\n\t\tos.Exit(1)\n\t}\n\tif serveMode {\n\t\tstartServer()\n\t}\n}\n')('GET /health');
  assert.match(cli, /^# route: main.go:\d+ GET \/health$/m, cli);
  // A run callback in a library config literal: possibly called at that call site.
  const run = go(['context', 'github.com/acme/lib'], 'func main() {\n\tlib.Run(context.Background(), lib.Config{Run: func() {\n' +
    '\t\tr := gin.New()\n\t\tr.GET("/x", h)\n\t\t_ = r.Run()\n\t}})\n}\n')('GET /x');
  assert.match(run, /^# route: main.go:14 GET \/x$/m, run);
  assert.match(run, /^handler main.go:\d+ h \[cond\]$/m, run);
  assert.match(run, /^# partial: Gin registration function func literal at main.go:12 passed to lib.Run unresolved \(main.go:12\)$/m, run);
  assert.match(run, /^# registered via: lib.Run\(\.\.\.\) at main.go:12$/m, run);
  assert.doesNotMatch(run, /^# complete/m, run);
  // An init callback registered with a library, on the engine a library getter hands out.
  const init = go(['github.com/acme/lib'], 'func initRouter() {\n\tr := lib.Engine()\n\tr.Use(gin.Logger())\n\tv1 := r.Group("/v1")\n' +
    '\tv1.POST("/items", h)\n}\n\nfunc main() {\n\tlib.RegisterInit(func() { initRouter() })\n\tlib.Start()\n}\n')('POST /v1/items');
  assert.match(init, /^# route: main.go:\d+ POST \/v1\/items$/m, init);
  assert.match(init, /^1 main.go:\d+ engine-middleware gin.Logger\(\) \[app; r.Use\]$/m, init);
  assert.match(init, /^# partial: engine origin unresolved \(main.go:12\)$/m, init);
  assert.match(init, /^# partial: Gin registration function func literal at main.go:\d+ passed to lib.RegisterInit unresolved/m, init);
  assert.doesNotMatch(init, /^# complete/m, init);
  // A named hook taking the engine as a parameter.
  const hook = go(['context', 'github.com/acme/lib'], 'func routes(r *gin.Engine) { r.GET("/y", h) }\n\n' +
    'func main() {\n\tapp := lib.New(context.Background(), lib.Options{OnStart: routes})\n\tapp.Run()\n}\n')('GET /y');
  assert.match(hook, /^handler main.go:\d+ h \[cond\]$/m, hook);
  assert.match(hook, /^# partial: engine origin unresolved \(main.go:\d+\)$/m, hook);
  // Router helpers no followed code calls: the outermost one runs first, so its helper gets its prefix.
  const helpers = go(['github.com/acme/lib'], 'type API struct{}\n\nfunc (a *API) Register(r *gin.RouterGroup) { r.GET("/a", h) }\n\n' +
    'func Setup(e *gin.Engine) { api := &API{}; api.Register(e.Group("/api")) }\n\nfunc main() { lib.Start() }\n');
  const helped = helpers('GET /api/a');
  assert.match(helped, /^# route: main.go:\d+ GET \/api\/a$/m, helped);
  assert.match(helped, /^# partial: entry unresolved: Setup followed without a caller from main/m, helped);
  assert.match(helpers('GET /a'), /: 0 results/);
  // No router registration anywhere: still no route.
  const none = go(['github.com/acme/lib'], 'func main() { lib.Run(func() { lib.Start() }) }\n')('GET /x');
  assert.match(none, /: 0 results/, none);
});

test('Gin keeps answers partial when a cobra callback that is not followed may reach the engine', t => {
  // cobra runs Args before the Run hooks; it is not followed. When it may reach the engine, the chain is partial.
  const main = args => 'package main\n\nimport (\n\t"os"\n\n\t"github.com/gin-gonic/gin"\n\t"github.com/spf13/cobra"\n)\n\n' +
    'func health(c *gin.Context) { c.Status(204) }\n\nfunc main() {\n\tr := gin.New()\n\troot := &cobra.Command{\n\t\tUse: "server",\n' +
    `\t\tArgs: func(cmd *cobra.Command, args []string) error { ${args}; return nil },\n` +
    '\t\tRun: func(cmd *cobra.Command, args []string) { r.Use(gin.Recovery()); r.GET("/health", health); r.Run() },\n\t}\n\troot.Execute()\n}\n';
  const logged = goProject(t, main('r.Use(gin.Logger())'))('GET /health');
  assert.match(logged, /^1 main.go:\d+ engine-middleware gin.Recovery\(\)/m, logged);
  assert.match(logged, /^# partial: CLI callback unresolved: Args of a command is not followed and may reach Gin/m, logged);
  assert.doesNotMatch(logged, /^# complete/m, logged);
  // A callback that cannot reach Gin keeps the answer complete.
  assert.match(goProject(t, main('os.Setenv("ACCESS_LOG", "1")'))('GET /health'), /^# complete/m);
  // The same holds for a field set by assignment.
  const assigned = goProject(t, main('os.Setenv("ACCESS_LOG", "1")').replace('\troot.Execute()',
    '\troot.ValidArgsFunction = func(cmd *cobra.Command, args []string, toComplete string) ([]string, cobra.ShellCompDirective) { r.Use(gin.Logger()); return nil, 0 }\n\troot.Execute()'))('GET /health');
  assert.match(assigned, /^# partial: CLI callback unresolved: ValidArgsFunction of a command is not followed and may reach Gin/m, assigned);
  // Sibling commands sharing a group built before them: one command's middleware may show for another.
  const shared = goProject(t, 'package main\n\nimport (\n\t"github.com/gin-gonic/gin"\n\t"github.com/spf13/cobra"\n)\n\n' +
    'func health(c *gin.Context) { c.Status(204) }\n\nfunc main() {\n\tr := gin.New()\n\tapi := r.Group("/api")\n\troot := &cobra.Command{Use: "app"}\n' +
    '\troot.AddCommand(&cobra.Command{Use: "admin", Run: func(*cobra.Command, []string) { api.Use(gin.Logger()); api.GET("/admin", health); r.Run() }})\n' +
    '\troot.AddCommand(&cobra.Command{Use: "serve", Run: func(*cobra.Command, []string) { api.GET("/health", health); r.Run() }})\n' +
    '\troot.Execute()\n}\n')('GET /api/health');
  assert.match(shared, /^# partial: cobra commands share a Gin router built before them; middleware of another command may show/m, shared);
  assert.doesNotMatch(shared, /^# complete/m, shared);
});

test('Gin keeps a prefix read from a variable unresolved inside a followed hook of a cobra CLI with flags', t => {
  // --admin-prefix defaults to /internal and writes adminPrefix before the Run hook runs, so GET /api/items reaches the
  // tenant route at runtime. However the variable is bound to the flag (directly, through a pointer variable, a helper,
  // or reassigned after the flag is declared), its value in the hook is unknown.
  const app = (setup, bind, extra = '') => 'package main\n\nimport (\n\t"net/http"\n\n\t"github.com/gin-gonic/gin"\n\t"github.com/spf13/cobra"\n)\n\n' +
    'func tenantAudit(c *gin.Context) { c.Next() }\nfunc adminAudit(c *gin.Context) { c.Next() }\n' +
    'func items(c *gin.Context) { c.Status(200) }\nfunc adminItems(c *gin.Context) { c.Status(200) }\n' + extra + '\n' +
    'func main() {\n\tr := gin.New()\n\tr.GET("/:tenant/items", tenantAudit, items)\n\troot := &cobra.Command{Use: "app",\n' +
    '\t\tRun: func(*cobra.Command, []string) { r.Group(adminPrefix, adminAudit).GET("/items", adminItems); http.ListenAndServe(":8080", r) }}\n' +
    setup + bind + '\troot.Execute()\n}\n';
  const flag = target => `\troot.Flags().StringVar(${target}, "admin-prefix", "/internal", "admin path prefix")\n`;
  const cases = {
    direct: app('\tadminPrefix := "/api"\n', flag('&adminPrefix')),
    pointer: app('\tadminPrefix := "/api"\n\tp := &adminPrefix\n', flag('p')),
    reassigned: app('\tvar adminPrefix string\n', flag('&adminPrefix') + '\tadminPrefix = "/api"\n'),
    helper: app('\tadminPrefix := "/api"\n', '\tflags(root, &adminPrefix)\n',
      `func flags(root *cobra.Command, p *string) {\n${flag('p')}}\n`)
  };
  for (const [name, source] of Object.entries(cases)) {
    const output = goProject(t, source)('GET /api/items');
    assert.doesNotMatch(output, /^# complete/m, `${name}\n${output}`);
    assert.match(output, /^route main\.go:\d+ GET \/<\?>\/items$/m, `${name}\n${output}`);
    assert.doesNotMatch(output, /GET \/api\/items$/m, `${name}\n${output}`);
  }
  // A literal prefix stays resolved.
  const literal = goProject(t, cases.direct.replace('r.Group(adminPrefix,', 'r.Group("/admin",'))('GET /admin/items');
  assert.match(literal, /adminAudit/, literal);
});

test('Gin follows urfave/cli command trees and never calls such an app complete', t => {
  const gomod = version => ({ 'go.mod': 'module example.com/app\n\ngo 1.22\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.10.0\n' +
    `\tgithub.com/urfave/cli/${version}\n)\n` });
  const notFollowed = /^# partial: urfave\/cli command hooks and flag callbacks not verified \(main.go:\d+\)$/m;
  // Reviewer repro, verbatim: a v2 Subcommands action calls Run on a local dev value whose middleware installs
  // gin.Logger() before gin.Recovery().
  const serve = 'func health(c *gin.Context) { c.Status(200) }\n\n' +
    'func serve(addr string, middleware ...gin.HandlerFunc) error {\n r := gin.New()\n r.Use(middleware...)\n r.GET("/healthz", health)\n return r.Run(addr)\n}\n\n';
  const subcommands = goProject(t, 'package main\n\nimport (\n "os"\n "github.com/gin-gonic/gin"\n "github.com/urfave/cli/v2"\n)\n\n' + serve +
    'type Server struct { middleware []gin.HandlerFunc }\nfunc (s Server) Run() error { return serve(":8080", s.middleware...) }\n\n' +
    'func main() {\n dev := Server{middleware: []gin.HandlerFunc{gin.Logger(), gin.Recovery()}}\n app := &cli.App{\n  Name: "server",\n' +
    '  Action: func(*cli.Context) error { return serve(":8080", gin.Recovery()) },\n  Commands: []*cli.Command{\n   &cli.Command{\n' +
    '    Name: "server",\n    Subcommands: []*cli.Command{\n     &cli.Command{Name: "dev", Action: func(*cli.Context) error { return dev.Run() }},\n' +
    '    },\n   },\n  },\n }\n _ = app.Run(os.Args)\n}\n', gomod('v2 v2.27.7'))('GET /healthz');
  assert.match(subcommands, notFollowed, subcommands);
  assert.doesNotMatch(subcommands, /^# complete/m, subcommands);
  // A v3 flag Action adding gin.Logger(), and an app whose routes main registers before Run: still partial.
  const v3 = goProject(t, 'package main\n\nimport (\n\t"context"\n\t"os"\n\n\t"github.com/gin-gonic/gin"\n\t"github.com/urfave/cli/v3"\n)\n\n' +
    'func health(c *gin.Context) { c.Status(204) }\n\nfunc main() {\n\tr := gin.New()\n\tr.Use(gin.Recovery())\n\tr.GET("/health", health)\n' +
    '\tapp := &cli.Command{\n\t\tName: "server",\n\t\tFlags: []cli.Flag{&cli.BoolFlag{Name: "access-log",\n' +
    '\t\t\tAction: func(ctx context.Context, c *cli.Command, v bool) error { r.Use(gin.Logger()); return nil }}},\n' +
    '\t\tAction: func(ctx context.Context, c *cli.Command) error { return r.Run(":8080") },\n\t}\n' +
    '\tif err := app.Run(context.Background(), os.Args); err != nil {\n\t\tos.Exit(1)\n\t}\n}\n', gomod('v3 v3.0.0-beta1'))('GET /health');
  assert.match(v3, /^# route: main.go:\d+ GET \/health$/m, v3);
  assert.match(v3, notFollowed, v3);
  assert.doesNotMatch(v3, /^# complete/m, v3);
  // Reviewer repro without urfave: time.AfterFunc runs a func literal calling a user Run method that builds a router.
  // Whether the value is package-level or local, the literal may register routes.
  const afterFunc = goProject(t, 'package main\n\nimport (\n "time"\n "github.com/gin-gonic/gin"\n)\n\n' + serve +
    'type Server struct{}\nvar dev Server\nfunc (s Server) Run() error { return serve(":8081", gin.Logger(), gin.Recovery()) }\n' +
    'func main() {\n time.AfterFunc(time.Second, func() { _ = dev.Run() })\n _ = serve(":8080", gin.Recovery())\n}\n')('GET /healthz');
  assert.match(afterFunc, /^# partial: Gin registration function func literal at main.go:\d+ passed to time.AfterFunc unresolved/m, afterFunc);
  assert.doesNotMatch(afterFunc, /^# complete/m, afterFunc);
  const local = goProject(t, 'package main\n\nimport (\n "time"\n "github.com/gin-gonic/gin"\n)\n\n' + serve +
    'type Server struct{ addr string }\nfunc (s Server) Run() error { return serve(s.addr, gin.Logger(), gin.Recovery()) }\n' +
    'func main() {\n dev := Server{addr: ":8081"}\n time.AfterFunc(time.Second, func() { _ = dev.Run() })\n _ = serve(":8080", gin.Recovery())\n}\n')('GET /healthz');
  assert.match(local, /^# partial: Gin registration function func literal at main.go:\d+ passed to time.AfterFunc unresolved/m, local);
  assert.doesNotMatch(local, /^# complete/m, local);
  // A captured engine that is only served adds nothing.
  const served = goProject(t, 'package main\n\nimport (\n "time"\n "github.com/gin-gonic/gin"\n)\n\nfunc health(c *gin.Context) { c.Status(200) }\n\n' +
    'type Server struct{}\nfunc (Server) Run() error { return nil }\n' +
    'func main() {\n r := gin.New()\n r.GET("/healthz", health)\n time.AfterFunc(time.Second, func() { _ = r.Run() })\n select {}\n}\n')('GET /healthz');
  assert.match(served, /^# complete/m, served);
});

test('Gin evaluates a call inside a flag literal once', t => {
  // Reviewer repro: setup(r) runs once in Go; its middleware is listed once.
  const output = goProject(t, 'package main\n\nimport (\n\t"github.com/gin-gonic/gin"\n\t"example.org/flagset"\n)\n\n' +
    'type config struct{ Prefix string }\n\nfunc audit(c *gin.Context) { c.Next() }\nfunc items(c *gin.Context) { c.Status(200) }\n' +
    'func setup(r *gin.Engine) *config {\n\tr.Use(audit)\n\treturn &config{Prefix: "/api"}\n}\n\n' +
    'func main() {\n\tr := gin.New()\n\t_ = &flagset.StringFlag{Name: "prefix", Destination: &setup(r).Prefix}\n\tr.GET("/items", items)\n\tr.Run()\n}\n')('GET /items');
  assert.ok((output.match(/engine-middleware audit/g) ?? []).length <= 1, output);
});

test('Gin keeps a nil fallback partial when the factory may return nil on another path', t => {
  // Reviewer repro: customRouter returns nil unless APP_CUSTOM_ROUTER is set, and main falls back to gin.Default().
  // The engine on one return path does not prove the factory never returns nil.
  const header = 'package main\n\nimport (\n\t"os"\n\n\t"github.com/gin-gonic/gin"\n)\n\n' +
    'func customRouter() *gin.Engine { if os.Getenv("APP_CUSTOM_ROUTER") == "" { return nil }; r := gin.New(); ' +
    'r.Use(gin.Recovery()); return r }\n';
  const main = 'func main() { r := customRouter(); if r == nil { r = gin.Default() }; r.GET("/health", health); _ = r.Run() }\n' +
    'func health(c *gin.Context) { c.Status(204) }\n';
  const factory = goProject(t, header + main)('GET /health');
  assert.match(factory, /^# partial: conditional reassignment of Gin router/m, factory);
  assert.doesNotMatch(factory, /^# complete/m, factory);
  // A wrapper that forwards such a factory may return nil too.
  const wrapped = goProject(t, header + 'func router() *gin.Engine { return customRouter() }\n' +
    main.replace('customRouter()', 'router()'))('GET /health');
  assert.match(wrapped, /^# partial: conditional reassignment of Gin router/m, wrapped);
  assert.doesNotMatch(wrapped, /^# complete/m, wrapped);
});

test('Gin keeps a matched route partial when a build-constrained file registers on its path', t => {
  const main = 'package main\n\nimport "github.com/gin-gonic/gin"\n\nvar r = gin.New()\n\n' +
    'func health(c *gin.Context) { c.Status(204) }\nfunc main() { r.GET("/health", health); _ = r.Run() }\n';
  const init = 'package main\n\nimport "github.com/gin-gonic/gin"\n\nfunc init() { r.Use(gin.Recovery()) }\n';
  // An init() in a GOOS file name suffix file adds middleware only on that platform.
  const suffix = goProject(t, main, { 'init_windows.go': init })('GET /health');
  assert.match(suffix, /^# partial: Gin registration from build-constrained file init_windows.go \(_windows.go file name\)/m, suffix);
  assert.doesNotMatch(suffix, /^# complete/m, suffix);
  // A //go:build constraint other than ignore.
  const tagged = goProject(t, main, { 'init_debug.go': '//go:build debug\n\n' + init })('GET /health');
  assert.match(tagged, /^# partial: Gin registration from build-constrained file init_debug.go \(\/\/go:build debug\)/m, tagged);
  assert.doesNotMatch(tagged, /^# complete/m, tagged);
  // A middleware declared only in a constrained file.
  const declared = goProject(t, main.replace('r.GET', 'r.Use(Auth); r.GET'),
    { 'auth_darwin_arm64.go': 'package main\n\nimport "github.com/gin-gonic/gin"\n\nfunc Auth(c *gin.Context) { c.Next() }\n' })('GET /health');
  assert.match(declared, /^# partial: Gin registration from build-constrained file auth_darwin_arm64.go \(_darwin_arm64.go file name\)/m, declared);
  assert.doesNotMatch(declared, /^# complete/m, declared);
  // The ignore tag excludes the file: nothing is added and the answer stays complete.
  const ignored = goProject(t, main, { 'gen.go': '//go:build ignore\n\n' + init })('GET /health');
  assert.doesNotMatch(ignored, /Recovery/, ignored);
  assert.match(ignored, /^# complete/m, ignored);
});

test('Gin keeps a matched route partial when a callback that may add middleware is handed to unanalyzed code', t => {
  const header = 'package main\n\nimport (\n\t"sync"\n\n\t"github.com/gin-gonic/gin"\n\t"github.com/spf13/cobra"\n)\n\n' +
    'var once sync.Once\nvar router = gin.New()\n\n' +
    'func setupRouter() *gin.Engine { once.Do(func() { router.Use(gin.Recovery()) }); return router }\n' +
    'func health(c *gin.Context) { c.Status(204) }\n';
  // Reviewer repro: gin.Recovery() is added inside sync.Once.Do, which the analysis does not run. The route matches, so the
  // answer must not claim a complete chain without Recovery.
  const cobra = goProject(t, header + 'func main() {\n\troot := &cobra.Command{Use: "app"}\n' +
    '\troot.AddCommand(&cobra.Command{Use: "serve", RunE: func(_ *cobra.Command, _ []string) error { r := setupRouter(); ' +
    'r.GET("/health", health); return r.Run() }})\n\t_ = root.Execute()\n}\n')('GET /health');
  assert.match(cobra, /cobra "serve" RunE/, cobra);
  assert.match(cobra, /^# partial: Gin registration function func literal at main.go:13 passed to once.Do unresolved \(main.go:13\)$/m, cobra);
  assert.doesNotMatch(cobra, /^# complete/m, cobra);
  // The same shape without cobra.
  const plain = goProject(t, header.replace('\t"github.com/spf13/cobra"\n', '') +
    'func main() {\n\tr := setupRouter()\n\tr.GET("/health", health)\n\t_ = r.Run()\n}\n')('GET /health');
  assert.match(plain, /^# partial: Gin registration function func literal at main.go:12 passed to once.Do unresolved/m, plain);
  assert.doesNotMatch(plain, /^# complete/m, plain);
  // A captured local engine and a declared function value are covered too.
  const local = goProject(t, 'package main\n\nimport (\n\t"sync"\n\n\t"github.com/gin-gonic/gin"\n)\n\n' +
    'func health(c *gin.Context) { c.Status(204) }\nfunc main() {\n\tvar once sync.Once\n\tr := gin.New()\n' +
    '\tonce.Do(func() { r.Use(gin.Recovery()) })\n\tsetup := func() { r.Use(gin.Logger()) }\n\tonce.Do(setup)\n' +
    '\tr.GET("/health", health)\n\t_ = r.Run()\n}\n')('GET /health');
  assert.equal(local.match(/^# partial: Gin registration function .* passed to once.Do unresolved/gm)?.length, 2, local);
  // Callbacks that only serve the engine, or never touch one, add nothing.
  const serving = goProject(t, 'package main\n\nimport (\n\t"log"\n\t"net/http"\n\t"sync"\n\n\t"github.com/gin-gonic/gin"\n' +
    '\t"golang.org/x/sync/errgroup"\n)\n\nfunc health(c *gin.Context) { c.Status(204) }\nfunc main() {\n\tvar g errgroup.Group\n' +
    '\tvar once sync.Once\n\tr := gin.New()\n\tonce.Do(func() { log.Println("start") })\n\tr.GET("/health", health)\n' +
    '\tsrv := &http.Server{Addr: ":8080", Handler: r}\n\tg.Go(func() error { return srv.ListenAndServe() })\n' +
    '\tg.Go(func() error { return r.Run(":9090") })\n\t_ = g.Wait()\n}\n')('GET /health');
  assert.match(serving, /^# complete: indexed backend chains$/m, serving);
});

test('Gin reports an unresolved router function slice only when its elements can register routes', t => {
  const slice = (declared, element) => goProject(t, 'package main\n\nimport (\n\t"os"\n\n\t"github.com/gin-gonic/gin"\n)\n\n' +
    'type check struct {\n\tname string\n\tfn   func() error\n}\n\nvar r = gin.New()\nvar items ' + declared + '\n\n' +
    'func ping() error { return nil }\nfunc grp(g *gin.RouterGroup) { g.Use(gin.Recovery()) }\n' +
    'func health(c *gin.Context) { c.Status(204) }\n\nfunc init() { items = append(items, ' + element + ') }\n\n' +
    // The early return keeps the loop from being unrolled, and Extend appends outside init().
    'func main() {\n\tfor _, it := range items {\n\t\tif len(os.Args) > 5 {\n\t\t\treturn\n\t\t}\n\t\t_ = it\n\t}\n' +
    '\tr.GET("/health", health)\n\t_ = r.Run()\n}\n\nfunc Extend() { items = append(items, ' + element + ') }\n')('GET /health');
  for (const [declared, element] of [['[]string', '"a"'], ['[]check', 'check{"db", ping}'], ['[]func() error', 'ping']]) {
    const output = slice(declared, element);
    assert.match(output, /^# complete: indexed backend chains$/m, `${declared}\n${output}`);
  }
  const router = slice('[]func(*gin.RouterGroup)', 'grp');
  assert.match(router, /^# partial: router function slice items unresolved \(main.go:\d+\)$/m, router);
});

test('Gin evaluates boolean config gates at the default config file and keeps them partial', t => {
  const { query, edit, cwd } = wasmProject(t, 'gin-config');
  const original = file => fs.readFileSync(path.join(__dirname, 'fixtures/gin-config', file), 'utf8');
  const restore = file => fs.writeFileSync(path.join(cwd, file), original(file));
  const names = output => [...output.matchAll(/^\d+ \S+ [a-z-]+ (\S+)/gm)].map(match => match[1]);
  // cobra --config default configs/app.yaml, read by a library-style Setup into package-level sections (app.https,
  // app.cors, app.pprof). https.enabled is absent (off), cors.enabled is true (on), pprof.enabled is false (off).
  const products = query('GET /api/products');
  golden('gin-config-products', products);
  assert.deepEqual(names(products), ['gin.Recovery()', 'middleware.Cors()', 'middleware.DebugLog', 'middleware.Trace', 'middleware.RequestID()']);
  assert.match(products, /^# partial: config gate HttpsConfig.Enabled off in configs\/app.yaml \(internal\/server\/server.go:17\)$/m);
  assert.match(products, /^# partial: config gate CorsConfig.Enabled on in configs\/app.yaml \(internal\/server\/server.go:20\)$/m);
  assert.match(products, /^\d+ \S+ engine-middleware middleware.Cors\(\) \[[^\]]*\]$/m);
  // gin.Mode() and gin.IsDebugging() checks are not configuration gates: they stay conditional.
  assert.match(products, /^\d+ \S+ engine-middleware middleware.DebugLog .*\[cond\]$/m);
  assert.match(products, /^\d+ \S+ engine-middleware middleware.Trace .*\[cond\]$/m);
  assert.doesNotMatch(products, /^# complete:/m);
  // Gates decide middleware layers only: a route registered behind a gate that is off stays a conditional route.
  const vars = query('GET /debug/vars');
  assert.match(vars, /^handler internal\/handlers\/products.go:\d+ handlers.Vars \[cond\]$/m, vars);
  assert.match(vars, /^# partial: conditional registration \(internal\/server\/server.go:35\)$/m);
  assert.doesNotMatch(vars, /config gate PprofConfig/);
  assert.doesNotMatch(vars, /^# complete:/m);
  // Config files are not index inputs: rewriting a source file refreshes the index after the config edit below.
  restore('internal/server/server.go');
  // A literal true runs the layer: no [cond], same partial.
  edit('configs/app.yaml', source => source.replace('    # enabled: true   # turn on behind a TLS terminator', '    enabled: true'));
  const on = query('GET /api/products');
  assert.deepEqual(names(on).slice(0, 3), ['gin.Recovery()', 'middleware.ForceHTTPS()', 'middleware.Cors()']);
  assert.match(on, /^# partial: config gate HttpsConfig.Enabled on in configs\/app.yaml \(internal\/server\/server.go:17\)$/m);
  assert.doesNotMatch(on, /ForceHTTPS\(\) .*\[cond\]/);
  restore('configs/app.yaml');
  // Whenever the default value cannot be read, the gate keeps today's conditional layer.
  const unresolved = (file, change, why) => {
    edit(file, change);
    const output = query('GET /api/products');
    assert.match(output, /^\d+ \S+ engine-middleware middleware.ForceHTTPS\(\) .*\[cond\]$/m, `${why}\n${output}`);
    assert.match(output, /^# partial: conditional registration \(internal\/server\/server.go:18\)$/m, `${why}\n${output}`);
    assert.doesNotMatch(output, /config gate HttpsConfig/, why);
    assert.doesNotMatch(output, /^# complete:/m, why);
    restore(file);
  };
  unresolved('cmd/root.go', source => source.replace('"configs/app.yaml"', '""'), 'no default file');
  unresolved('cmd/root.go', source => source.replace('"configs/app.yaml"', '"configs/missing.yaml"'), 'default file missing');
  unresolved('cmd/root.go', source => source.replace('"configs/app.yaml"', 'os.Getenv("SHOP_CONFIG")'), 'env-only path');
  unresolved('cmd/root.go', source => source.replace('\t\treturn server.Run()', '\t\t_ = config.Setup("configs/prod.yaml")\n\t\treturn server.Run()'),
    'several loader calls');
  unresolved('cmd/root.go', source => source.replace('func Execute() {', 'func init() { configYml = os.Getenv("SHOP_CONFIG") }\n\nfunc Execute() {'),
    'path assigned in code');
  unresolved('configs/app.yaml', source => source.replace('    port: 8443', '    enabled: "true"\n    port: 8443'), 'quoted value');
  unresolved('configs/app.yaml', source => source.replace('    port: 8443', '    enabled: yes\n    port: 8443'), 'non-literal bool');
  unresolved('configs/app.yaml', source => source.replace('  https:\n', '  https: &tls\n'), 'anchor');
  unresolved('pkg/config/config.go', source => source.replace('\tApplicationConfig.Name = s.App.Name',
    '\tHttpsConfig.Enabled = os.Getenv("HTTPS") == "1"\n\tApplicationConfig.Name = s.App.Name'), 'field written in code');
  unresolved('pkg/config/config.go', source => source.replace('\tHttpsConfig       = new(Https)', '\tHttpsConfig       = &Https{Enabled: true}'),
    'non-zero initial value for an absent key');
});

test('Gin evaluates guards on settings defaults and keeps them partial', t => {
  const { query, edit, cwd } = wasmProject(t, 'gin-settings-defaults');
  const original = file => fs.readFileSync(path.join(__dirname, 'fixtures/gin-settings-defaults', file), 'utf8');
  const restore = file => fs.writeFileSync(path.join(cwd, file), original(file));
  // Getters fall back to a package-level defaults map through getString/getBool: allowedHost "" (HostCheck skipped),
  // auditEnabled "true" (Audit runs), exportEnabled "false" (the export route is never registered).
  const show = query('GET /api/users/1');
  assert.match(show, /^1 \S+ engine-middleware server.Audit \[[^\]]*\]\nhandler \S+ server.Show$/m, show);
  assert.doesNotMatch(show, /HostCheck|\[cond\]/, show);
  assert.match(show, /^# assumes default allowedHost="" \(internal\/service\/config.go:11; config may override\)$/m, show);
  assert.match(show, /^# assumes default auditEnabled="true" \(internal\/service\/config.go:13; config may override\)$/m, show);
  assert.match(show, /^# partial: settings default assumed \(internal\/server\/server.go:27\)$/m, show);
  assert.doesNotMatch(show, /^# complete:/m, show);
  // The export route, registered after its sibling, does not exist at the default settings: the sibling answers alone,
  // naming the assumption.
  const exported = query('GET /api/export/1');
  assert.match(exported, /^handler \S+ server.Show$/m, exported);
  assert.match(exported, /^# partial: GET \/api\/export\/:id not registered at default exportEnabled="false": settings default assumed \(internal\/server\/server.go:35\)$/m, exported);
  assert.doesNotMatch(exported, /^# complete:/m, exported);
  // A literal "true" default registers it without [cond].
  edit('internal/service/config.go', source => source.replace('"exportEnabled": "false"', '"exportEnabled": "true"'));
  const on = query('GET /api/export/1');
  assert.match(on, /^handler \S+ server.Export$/m, on);
  assert.match(on, /^# assumes default exportEnabled="true" /m, on);
  assert.doesNotMatch(on, /\[cond\]|^# complete:/m, on);
  restore('internal/service/config.go');
  // Whenever the default cannot be read, the guard keeps today's conditional layer and route.
  const unresolved = (change, why) => {
    edit('internal/service/config.go', change);
    const output = query('GET /api/users/1');
    assert.match(output, /^\d+ \S+ engine-middleware server.HostCheck\(host\) .*\[cond\]$/m, `${why}\n${output}`);
    assert.match(output, /^# partial: conditional registration \(internal\/server\/server.go:28\)$/m, `${why}\n${output}`);
    assert.doesNotMatch(output, /allowedHost/, why);
    assert.doesNotMatch(output, /^# complete:/m, why);
    restore('internal/service/config.go');
  };
  unresolved(source => source.replace('return s.getString("allowedHost")', 'return s.getString(hostKey)') + '\nvar hostKey = "allowed" + "Host"\n',
    'non-literal key');
  unresolved(source => source + '\nfunc init() { settingDefaults["allowedHost"] = "example.com" }\n', 'map mutated elsewhere');
  // Common getter idioms read the same defaults: ranging over the map, reading or comparing a literal key elsewhere, a
  // comma-ok read in the not-found branch next to a store lookup, and a bool getter parsing through a pure helper.
  const variants = {
    'range over the map': source => source + `
func (s *ConfigService) Seed() {
	for k, v := range settingDefaults {
		s.seed(k, v)
	}
}
func (s *ConfigService) seed(k, v string) { s.values[k] = v }
`,
    'literal-key reads': source => source + `
func (s *ConfigService) DefaultHost() string            { return settingDefaults["allowedHost"] }
func (s *ConfigService) IsDefaultExport(v string) bool { return v == settingDefaults["exportEnabled"] }
func (s *ConfigService) AuditDefault() bool {
	b, _ := strconv.ParseBool(settingDefaults["auditEnabled"])
	return b
}
`,
    'comma-ok read': source => source.replace('"errors"', '"errors"\n\t"fmt"').replace(/func \(s \*ConfigService\) getString[\s\S]*?\n}\n/, `func (s *ConfigService) getString(key string) (string, error) {
	stored := s.values
	if cached, ok := stored[key]; ok {
		return cached, nil
	}
	row, err := s.find(key)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			value, ok := settingDefaults[key]
			if !ok {
				return "", fmt.Errorf("unknown setting %q", key)
			}
			return value, nil
		}
		return "", err
	}
	return row.Value, nil
}

type setting struct{ Value string }

func (s *ConfigService) find(key string) (*setting, error) {
	if _, err := s.store(key); err != nil {
		return nil, err
	}
	return &setting{Value: s.values[key]}, nil
}
`),
    'parse through a helper': source => source.replace('return strconv.ParseBool(v)', 'return strconv.ParseBool(normalize(key, v))') + `
func normalize(key, stored string) string {
	if stored == "" {
		if d, ok := settingDefaults[key]; ok {
			return d
		}
	}
	return stored
}
`
  };
  for (const [why, change] of [...Object.entries(variants), ['all idioms', source => Object.values(variants).reduce((text, apply) => apply(text), source)]]) {
    edit('internal/service/config.go', change);
    const output = query('GET /api/users/1');
    assert.match(output, /^1 \S+ engine-middleware server.Audit \[[^\]]*\]$/m, `${why}\n${output}`);
    assert.doesNotMatch(output, /HostCheck|\[cond\]|^# complete:/m, `${why}\n${output}`);
    assert.match(output, /^# assumes default allowedHost="" \(internal\/service\/config.go:\d+; config may override\)$/m, `${why}\n${output}`);
    assert.match(output, /^# assumes default auditEnabled="true" /m, `${why}\n${output}`);
    const exported = query('GET /api/export/1');
    assert.match(exported, /^handler \S+ server.Show$/m, `${why}\n${exported}`);
    assert.match(exported, /not registered at default exportEnabled="false"/, `${why}\n${exported}`);
    restore('internal/service/config.go');
  }
});

test('Gin keeps a route gated on an unset environment variable partial when its path is unresolved or env comes from a file', t => {
  // At the default (ENABLE_METRICS unset) the metrics route is absent; its prefix is unresolved, so it may shadow any route.
  const plain = wasmProject(t, 'gin-env-prefix');
  const metrics = plain.query('GET /ops/metrics');
  assert.match(metrics, /^handler \S+ page$/m, metrics);
  assert.match(metrics, /^# partial: GET \/<\?>\/metrics not registered at default ENABLE_METRICS="": settings default assumed \(main.go:16\)$/m, metrics);
  assert.doesNotMatch(metrics, /^# complete:/m, metrics);
  // A resolved path keeps the shadow note on the routes it overlaps only.
  const debug = plain.query('GET /ops/debug');
  assert.match(debug, /^# partial: GET \/ops\/debug not registered at default ENABLE_DEBUG="": settings default assumed \(main.go:20\)$/m, debug);
  // A request neither could match (the unresolved route still ends in /metrics) names neither.
  const health = plain.query('GET /health');
  assert.doesNotMatch(health, /ENABLE_DEBUG|ENABLE_METRICS/, health);
  // An empty prefix: /metrics itself.
  plain.edit('main.go', source => source.replace('r.GET("/health", page)', 'r.GET("/:any", page)'));
  const root = plain.query('GET /metrics');
  assert.match(root, /GET \/<\?>\/metrics not registered at default ENABLE_METRICS=""/, root);
  assert.doesNotMatch(root, /^# complete:/m, root);
  // A `.env` at the module root setting the key, or a dotenv loader, makes the guard undetermined (conditional), never complete.
  const dotenv = wasmProject(t, 'gin-env-prefix');
  fs.writeFileSync(path.join(dotenv.cwd, '.env'), 'ENABLE_METRICS=true\nMETRICS_PREFIX=/ops\n');
  const fromFile = dotenv.query('GET /ops/metrics');
  assert.match(fromFile, /^# ambiguous wrappers GET \/ops\/metrics/m, fromFile);
  assert.doesNotMatch(fromFile, /ENABLE_METRICS=""|^# complete:/m, fromFile);
  assert.match(dotenv.query('GET /ops/debug'), /not registered at default ENABLE_DEBUG=""/);
  // So does a Dockerfile ENV.
  const docker = wasmProject(t, 'gin-env-prefix');
  fs.writeFileSync(path.join(docker.cwd, 'Dockerfile'), 'FROM golang\nENV GIN_MODE=release \\\n    ENABLE_DEBUG=true\n');
  const fromDocker = docker.query('GET /ops/debug');
  assert.match(fromDocker, /\[cond\]/, fromDocker);
  assert.doesNotMatch(fromDocker, /ENABLE_DEBUG=""|settings default assumed|^# complete:/m, fromDocker);
  assert.match(docker.query('GET /ops/metrics'), /not registered at default ENABLE_METRICS=""/);
  // A parameter after a literal prefix inside a segment (`/v:version`) is a parameter to Gin: it overlaps the absent route.
  const versioned = wasmProject(t, 'gin-env-prefix');
  versioned.edit('main.go', source => source.replace('r.GET("/health", page)', 'r.GET("/api/v:version/debug", page)')
    .replace('r.GET("/ops/debug", metricsAuth, metrics)', 'r.GET("/api/v1/debug", metricsAuth, metrics)'));
  const shared = versioned.query('GET /api/v:version/debug');
  assert.match(shared, /GET \/api\/v1\/debug not registered at default ENABLE_DEBUG=""/, shared);
  assert.doesNotMatch(shared, /^# complete:/m, shared);
  const loader = wasmProject(t, 'gin-env-prefix');
  loader.edit('main.go', source => source.replace('"os"', '"os"\n\n\t"github.com/joho/godotenv"').replace('r := gin.New()', '_ = godotenv.Load()\n\tr := gin.New()'));
  for (const target of ['GET /ops/metrics', 'GET /ops/debug']) {
    const output = loader.query(target);
    assert.doesNotMatch(output, /settings default assumed|^# complete:/m, output);
    assert.match(output, /^# partial: /m, output);
  }
});

test('Gin evaluates viper config gates and keeps unreadable viper setups conditional', t => {
  const { query, edit, cwd } = wasmProject(t, 'gin-config-viper');
  const original = file => fs.readFileSync(path.join(__dirname, 'fixtures/gin-config-viper', file), 'utf8');
  const restore = file => fs.writeFileSync(path.join(cwd, file), original(file));
  // flag.String default config/settings.yml, viper.New().SetConfigFile, Unmarshal into a local Config returned to main.
  // features.metrics false (off), features.audit absent with a literal SetDefault true (on), server.https absent and
  // negated (the else branch is off), server.enable_pprof true (pprof.Register runs: its partial stays).
  const items = query('GET /items');
  golden('gin-config-viper-items', items);
  assert.match(items, /^1 \S+ engine-middleware router.Logger \[[^\]]*\]\n2 \S+ engine-middleware router.Audit \[[^\]]*\]\nhandler /m, items);
  assert.match(items, /^# partial: config gate Features.Metrics off in config\/settings.yml \(internal\/router\/router.go:19\)$/m);
  assert.match(items, /^# partial: config gate Features.Audit on in config\/settings.yml \(internal\/router\/router.go:22\)$/m);
  assert.match(items, /^# partial: config gate Server.Https off in config\/settings.yml \(internal\/router\/router.go:25\)$/m);
  assert.match(items, /^# partial: unresolved registration call pprof.Register/m);
  assert.doesNotMatch(items, /^# complete:/m);
  const conditional = (file, change, why, layer = 'Metrics') => {
    edit(file, change);
    const output = query('GET /items');
    assert.match(output, new RegExp(`^\\d+ \\S+ engine-middleware router.${layer} .*\\[cond\\]$`, 'm'), `${why}\n${output}`);
    assert.doesNotMatch(output, /^# complete:/m, why);
    restore(file);
  };
  const config = 'internal/config/config.go';
  conditional(config, source => source.replace('\tv.AutomaticEnv()', '\tv.AutomaticEnv()\n\t_ = v.BindEnv("features.metrics", "METRICS")'),
    'env binding of the key');
  conditional(config, source => source.replace('\tv.AutomaticEnv()', '\tv.AutomaticEnv()\n\tv.SetDefault(strings.ToLower("FEATURES.METRICS"), true)'),
    'computed default key');
  conditional(config, source => source.replace('\tv.SetDefault("features.audit", true)', '\tv.SetDefault("features.audit", os.Getenv("AUDIT") != "")')
    .replace('import (', 'import (\n\t"os"'), 'computed default value', 'Audit');
  conditional(config, source => source.replace('\tif err := v.ReadInConfig(); err != nil {',
    '\tif err := v.MergeInConfig(); err != nil {\n\t\treturn nil, err\n\t}\n\tif err := v.ReadInConfig(); err != nil {'), 'merged config');
  conditional('main.go', source => source.replace('flag.String("config", "config/settings.yml"', 'flag.String("config", os.Getenv("CONFIG")')
    .replace('"log"', '"log"\n\t"os"'), 'env-only path');
  conditional('internal/router/router.go', source => source.replace('func New(cfg *config.Config) *gin.Engine {',
    'func Test() *gin.Engine { return New(&config.Config{}) }\n\nfunc New(cfg *config.Config) *gin.Engine {'), 'another Config value');
  // One existing settings file next to the config name resolves like SetConfigFile.
  fs.writeFileSync(path.join(cwd, 'config/settings.json'), '{"features": {"metrics": true}}');
  conditional(config, source => source.replace('\tv.SetConfigFile(path)', '\tv.AddConfigPath("config")\n\tv.SetConfigName("settings")'),
    'two candidate files');
  fs.rmSync(path.join(cwd, 'config/settings.json'));
  edit(config, source => source.replace('\tv.SetConfigFile(path)', '\tv.AddConfigPath("config")\n\tv.SetConfigName("settings")'));
  assert.match(query('GET /items'), /^# partial: config gate Features.Metrics off in config\/settings.yml/m);
  restore(config);
  // A pointer section missing from the file stays nil: never read as false.
  edit(config, source => source.replace('\tServer   ServerConfig `mapstructure:"server"`', '\tServer   *ServerConfig `mapstructure:"server"`'));
  edit('config/settings.yml', source => source.replace(/^server:\n(?:  .*\n)+/m, ''));
  const nil = query('GET /items');
  assert.match(nil, /^\d+ \S+ engine-middleware router.ForceHTTPS .*\[cond\]$/m, nil);
  assert.doesNotMatch(nil, /config gate Server.Https/);
  restore(config);
  restore('config/settings.yml');
  // A route behind a gate that is off at the default config is still registered conditionally, so a route whose
  // path only overlaps it through a literal-prefix parameter never hides it.
  edit('internal/router/router.go', source => source.replace(/func New\(cfg \*config.Config\) \*gin.Engine \{[^]*?\n\}\n/,
    'func New(cfg *config.Config) *gin.Engine {\n\tr := gin.New()\n\tr.Use(Logger)\n\tif cfg.Features.Metrics {\n' +
    '\t\tr.GET("/api/v1/items", Metrics, Items)\n\t}\n\tr.GET("/api/v:version/items", Audit, Items)\n\treturn r\n}\n'));
  const gatedRoute = query('GET /api/v1/items');
  assert.match(gatedRoute, /^# route: internal\/router\/router.go:\d+ GET \/api\/v1\/items$/m, gatedRoute);
  assert.match(gatedRoute, /^1 \S+ engine-middleware router.Logger \[[^\]]*\]\n2 \S+ route-middleware router.Metrics \[[^\]]*\]\nhandler \S+ router.Items \[cond\]$/m, gatedRoute);
  assert.match(gatedRoute, /^# partial: conditional registration \(internal\/router\/router.go:\d+\)$/m);
  assert.doesNotMatch(gatedRoute, /config gate/);
  assert.doesNotMatch(gatedRoute, /^# complete:/m);
});

test('FastAPI follows dependencies declared through type aliases and keeps unresolved annotations partial', t => {
  // Checked against fastapi 0.136.0 (Python 3.13) by walking each APIRoute.dependant in solve order with use_cache:
  //   GET  /api/v1/users/{pk}             JWTAuth, get_db
  //   GET  /api/v1/users                  JWTAuth, get_db, page_params
  //   POST /api/v1/users                  JWTAuth, get_db_transaction, audit_log, get_db, get_current_user, require_scopes
  //   GET  /api/v1/users/search/external  JWTAuth, get_db
  // FastAPI 0.129.0 analyze_param unpacks a TypeAliasType once (`annotation.__value__`); 0.128.0 does not.
  const { query, edit } = wasmProject(t, 'fastapi-type-alias');
  const create = query('POST /api/v1/users');
  golden('fastapi-type-alias-create', create);
  const read = chainOf(query('GET /api/v1/users/1'));
  assert.match(read, /^1 \S+ dependency JWTAuth\(\) \[router;[^\n]*\n2 backend\/database\/db.py:\d+ dependency get_db \[param; via get_user.db;[^\n]*\[yield\]\nhandler /m);
  assert.doesNotMatch(read, /type alias|unresolved/);
  const list = chainOf(query('GET /api/v1/users'));
  assert.match(list, /^2 \S+ dependency get_db \[param; via list_users.db;[^\n]*\n3 \S+ dependency page_params \[param; via list_users.page;/m);
  const external = query('GET /api/v1/users/search/external');
  assert.match(external, /^# partial: parameter annotation PageParams unresolved; may carry Depends \(backend\/app\/api\/v1\/user.py:39\)$/m);
  assert.doesNotMatch(external, /annotation (?:str|CurrentSession)\b/);

  // Before 0.129.0 the type alias parameters are not dependencies: no layer, and the answer says why.
  edit('pyproject.toml', text => text.replace('fastapi==0.135.0', 'fastapi==0.128.0'));
  const old = query('POST /api/v1/users');
  assert.doesNotMatch(old, /dependency (?:get_db|get_db_transaction|require_scopes|get_current_user)\b/);
  assert.match(old, /dependency audit_log \[route; via route dependencies;/);
  assert.match(old, /^# partial: parameter annotation CurrentUser is a type alias; FastAPI before 0\.129\.0 does not unpack it/m);
  assert.match(old, /^# partial: parameter annotation CurrentSessionTransaction is a type alias; FastAPI before 0\.129\.0 does not unpack it/m);
  // TypeAlias-annotated assignments are the Annotated object itself in every release.
  const oldList = chainOf(query('GET /api/v1/users'));
  assert.match(oldList, /dependency get_db \[param; via list_users.db;/);
  assert.doesNotMatch(oldList, /page_params/);
  assert.match(oldList, /^# partial: parameter annotation PageQuery is a type alias; FastAPI before 0\.129\.0 does not unpack it/m);

  // A range that admits releases on both sides keeps the layers, marked possible, with a partial.
  edit('pyproject.toml', text => text.replace('fastapi==0.128.0', 'fastapi>=0.115'));
  const range = chainOf(query('GET /api/v1/users/1'));
  assert.match(range, /dependency get_db \[param; via get_user.db;[^\n]*\[yield\] \[possible\]/);
  assert.match(range, /^# partial: parameter annotation CurrentSession is a type alias; FastAPI unpacks it from 0\.129\.0/m);
  edit('pyproject.toml', text => text.replace('fastapi>=0.115', 'fastapi>=0.130,<1'));
  assert.doesNotMatch(query('GET /api/v1/users/1'), /type alias|possible/);

  // A type alias of a type alias is unpacked once: FastAPI sees a TypeAliasType, not Annotated.
  edit('backend/database/db.py', text => text + 'type SessionAlias = CurrentSession\n');
  edit('backend/app/api/v1/user.py', text => text
    .replace('from backend.database import', 'from backend.database.db import SessionAlias\nfrom backend.database import')
    .replace('async def get_user(db: CurrentSession,', 'async def get_user(db: SessionAlias,'));
  const twice = query('GET /api/v1/users/1');
  assert.doesNotMatch(twice, /dependency get_db\b/);
  assert.match(twice, /^# partial: parameter annotation SessionAlias is a type alias of a type alias; FastAPI unpacks one level/m);

  // Names that cannot be followed are never silent: star imports, TYPE_CHECKING imports, forward references and
  // Annotated metadata from an unindexed package.
  edit('backend/app/api/v1/user.py', text => text
    .replace('from pagination_kit import PageParams', 'from pagination_kit import PageParams, page_dep\nfrom backend.database.db import *')
    .replace('async def search_users(db: CurrentSession, page: PageParams, q: str = "")',
      'async def search_users(db: StarSession, page: "PageParams", extra: Annotated[int, page_dep], when: datetime, q: str = "")'));
  const unresolved = query('GET /api/v1/users/search/external');
  assert.match(unresolved, /^# partial: parameter annotation StarSession unresolved; may carry Depends/m);
  assert.match(unresolved, /^# partial: parameter annotation "PageParams" unresolved; may carry Depends/m);
  assert.match(unresolved, /^# partial: Annotated metadata page_dep unresolved; may carry Depends/m);
  assert.doesNotMatch(unresolved, /annotation (?:datetime|str)\b|^# complete/m);
});

test('FastAPI dependency cache keys follow the detected release: scopes in use, Depends(scope=...) and shared lists', t => {
  // Checked by calling each route with TestClient and recording the call order:
  //   fastapi 0.129.0  /items  get_db > get_current_user > audit > get_db (user is db; export_db is separate)
  //                    /plain  get_db > load_user                  /token  bearer > token_user > bearer
  //   fastapi 0.123.0  /plain  get_db > load_user                  /token  bearer > token_user
  //   fastapi 0.122.0 and 0.120.4  /plain  get_db > load_user > get_db   /token  bearer > token_user > bearer
  //   every release    /scoped scoped_check > require_admin > scoped_check (SecurityScopes makes the scopes count)
  //   fastapi 0.129.0  /pager  Pager (Depends() from app/markers.py, the callable taken from the Annotated type)
  const { query, edit } = wasmProject(t, 'fastapi-dependency-cache');
  const route = (target, ...lines) => assert.equal(chainOf(query(target)).split('\n').filter(line => /^\d+ /.test(line))
    .map(line => line.replace(/^\d+ app\/main\.py:\d+ dependency /, '').replace(/ \[param; via ([^;\]]+)(?:;[^\n]*?)?\](?=(?: \[\w+\])*$)/, ' $1')).join('\n'), lines.join('\n'));
  const items = query('GET /items');
  route('GET /items', 'get_db read_items.user > get_current_user.db [yield]', 'get_current_user read_items.user',
    'audit read_items._audit', 'get_db read_items.export_db [yield]');
  assert.match(items, /^# cached: get_db \(reused at app\/main\.py:21\)$/m);
  assert.doesNotMatch(items, /caching may differ|possible/);
  route('GET /plain', 'get_db read_plain.user > load_user.db [yield]', 'load_user read_plain.user');
  const scoped = ['scoped_check read_scoped._admin > require_admin._check', 'require_admin read_scoped._admin', 'scoped_check read_scoped._check'];
  route('GET /scoped', ...scoped);
  const bearer = 'Bearer(tokenUrl="token")';
  route('GET /token', `${bearer} read_token._user > token_user.token`, 'token_user read_token._user', `${bearer} read_token.token`);
  // A Depends() without a callable stored in another module takes the Annotated type from the parameter's module.
  assert.match(query('GET /pager'), /^1 app\/markers\.py:4 dependency Pager \[param; via read_pager\.pager; def app\/main\.py:\d+\]$/m);

  // 0.123.0 to 0.123.8 do not count a security scheme instance as using scopes.
  edit('pyproject.toml', text => text.replace('fastapi==0.129.0', 'fastapi==0.123.0'));
  route('GET /plain', 'get_db read_plain.user > load_user.db [yield]', 'load_user read_plain.user');
  route('GET /token', `${bearer} read_token._user > token_user.token`, 'token_user read_token._user');
  // Before 0.123.0 inherited scopes are always part of the key.
  for (const pin of ['fastapi==0.122.0', 'fastapi==0.120.4']) {
    edit('pyproject.toml', text => text.replace(/fastapi==[\d.]+/, pin));
    route('GET /plain', 'get_db read_plain.user > load_user.db [yield]', 'load_user read_plain.user', 'get_db read_plain.db [yield]');
    route('GET /scoped', ...scoped);
    route('GET /token', `${bearer} read_token._user > token_user.token`, 'token_user read_token._user', `${bearer} read_token.token`);
  }
  // A range spanning both keeps the order, with the layer that may be cached marked possible and a partial.
  edit('pyproject.toml', text => text.replace(/fastapi==[\d.]+/, 'fastapi>=0.115'));
  const range = query('GET /plain');
  route('GET /plain', 'get_db read_plain.user > load_user.db [yield]', 'load_user read_plain.user', 'get_db read_plain.db [yield] [possible]');
  assert.match(range, /^# partial: dependency caching may differ across the admitted fastapi versions \(app\/main\.py:22\)$/m);
  route('GET /scoped', ...scoped);
  assert.doesNotMatch(query('GET /scoped'), /caching may differ/);
  edit('pyproject.toml', text => text.replace('fastapi>=0.115', 'fastapi>=0.124,<1'));
  route('GET /plain', 'get_db read_plain.user > load_user.db [yield]', 'load_user read_plain.user');
  assert.doesNotMatch(query('GET /token'), /caching may differ|possible/);
});

const tsconfigPaths = path.join(__dirname, 'fixtures/nest-tsconfig-paths');

test('Nest resolves tsconfig path aliases declared through the entry config extends chain', t => {
  const { query } = project(t, tsconfigPaths);
  // apps/api/tsconfig.app.json -> tsconfig.json -> ../../tsconfig.base.json (JSONC, paths + baseUrl).
  golden('nest-tsconfig-paths', query('GET /api/v1/users/:id'));
  golden('nest-tsconfig-paths-v2', query('GET /api/v2/users'));
  assert.match(query('GET /api/v1/health'), /# complete:/);
  assert.match(query('GET /api/v1/users'), /0 results/);
});

test('Nest keeps an alias missing from tsconfig paths partial', t => {
  const { edit, query } = project(t, tsconfigPaths);
  edit('tsconfig.base.json', content => content.replace(/\s*"@acme\/common\/\*": \[[^\]]*\],[^\n]*/, ''));
  const output = query('GET /api/v1/users/:id');
  assert.match(output, /^# partial: /m, output);
  assert.doesNotMatch(output, /# complete:/);
  assert.doesNotMatch(output, /def libs\/common/);
});

test('Nest follows tsc semantics for tsconfig paths, baseUrl and extends', t => {
  const { cwd, edit, query } = project(t, tsconfigPaths);
  const target = 'GET /api/v1/users/:id';
  const complete = output => {
    assert.match(output, /guard ThrottleGuard .*\n.*guard AuthGuard .*\n.*guard RolesGuard /, output);
    assert.match(output, /# complete:/, output);
  };
  // Without baseUrl, paths targets are relative to the config that declares them.
  edit('tsconfig.base.json', content => content.replace('"baseUrl": ".",', '').replace(/"(apps|libs)\//g, '"./$1/'));
  complete(query(target));
  // baseUrl is relative to its own config, and paths targets to that baseUrl.
  edit('tsconfig.base.json', content => content.replace('"paths"', '"baseUrl": "apps",\n    "paths"')
    .replace('"./apps/api/src/*"', '"api/src/*"').replace('"./libs/common/src/lib/*"', '"../libs/common/src/lib/*"'));
  complete(query(target));
  // Multiple targets are tried in order and a longer prefix wins.
  edit('tsconfig.base.json', content => content.replace('"@acme/common/*": [', '"@acme/*": ["missing/*"],\n      "@acme/common/*": ["missing/*", '));
  complete(query(target));
  // A child's paths replace the inherited map rather than merging with it.
  edit('apps/api/tsconfig.json', content => content.replace('"esModuleInterop": true',
    '"esModuleInterop": true, "baseUrl": ".", "paths": { "@acme/api/*": ["src/*"] }'));
  let output = query(target);
  assert.doesNotMatch(output, /# complete:/);
  assert.doesNotMatch(output, /def libs\/common/);
  edit('apps/api/tsconfig.json', content => content.replace(', "baseUrl": ".", "paths": { "@acme/api/*": ["src/*"] }', ''));
  // Array extends (TS 5), with the later config overriding the earlier one.
  fs.writeFileSync(path.join(cwd, 'tsconfig.empty.json'), '{ "compilerOptions": { "paths": {} } }');
  edit('apps/api/tsconfig.json', content => content.replace('"extends": "../../tsconfig.base.json"',
    '"extends": ["../../tsconfig.empty.json", "../../tsconfig.base.json"]'));
  complete(query(target));
  edit('apps/api/tsconfig.json', content => content.replace('["../../tsconfig.empty.json", "../../tsconfig.base.json"]',
    '["../../tsconfig.base.json", "../../tsconfig.empty.json"]'));
  assert.doesNotMatch(query(target), /# complete:/);
  // A package specifier resolves from node_modules.
  fs.mkdirSync(path.join(cwd, 'node_modules/@acme/tsconfig'), { recursive: true });
  fs.renameSync(path.join(cwd, 'tsconfig.base.json'), path.join(cwd, 'node_modules/@acme/tsconfig/base.json'));
  edit('node_modules/@acme/tsconfig/base.json', content => content.replace('"baseUrl": "apps"', '"baseUrl": "../../../apps"'));
  edit('apps/api/tsconfig.json', content => content.replace('["../../tsconfig.base.json", "../../tsconfig.empty.json"]',
    '"@acme/tsconfig/base.json"'));
  complete(query(target));
  // An edit to the inherited config outside the project sources refreshes the index.
  edit('node_modules/@acme/tsconfig/base.json', content => content.replace('"@acme/common/*"', '"@acme/shared/*"'));
  assert.doesNotMatch(query(target), /# complete:/);
});

test('Nest reports a missing extends target and disagreeing project configs as partial', t => {
  const { cwd, edit, query } = project(t, tsconfigPaths);
  const target = 'GET /api/v1/users/:id';
  edit('apps/api/tsconfig.json', content => content.replace('../../tsconfig.base.json', '../../tsconfig.missing.json'));
  let output = query(target);
  assert.match(output, /^# partial: tsconfig extends unresolved \(apps\/api\/tsconfig\.json:2\)$/m, output);
  assert.doesNotMatch(output, /# complete:/);
  edit('apps/api/tsconfig.json', content => content.replace('../../tsconfig.missing.json', '../../tsconfig.base.json'));
  // The build config named by nest-cli.json and the nearest config map the aliases differently.
  fs.writeFileSync(path.join(cwd, 'tsconfig.build.json'), `{
    "extends": "./tsconfig.base.json",
    "compilerOptions": { "paths": { "@acme/api/*": ["apps/api/src/*"], "@acme/common/*": ["libs/other/*"] } },
    "include": ["apps/**/*.ts", "libs/**/*.ts"]
  }`);
  edit('nest-cli.json', content => content.replace(/"tsConfigPath": "apps\/api\/tsconfig.app.json"/g, '"tsConfigPath": "tsconfig.build.json"'));
  output = query(target);
  assert.match(output, /^# partial: tsconfig paths differ between configs for the entry file \(tsconfig.build.json:1\)$/m, output);
  assert.doesNotMatch(output, /# complete:/);
  // An Nx-style project.json naming the nearest config, without nest-cli.json.
  fs.unlinkSync(path.join(cwd, 'nest-cli.json'));
  fs.unlinkSync(path.join(cwd, 'tsconfig.build.json'));
  fs.writeFileSync(path.join(cwd, 'apps/api/project.json'),
    '{ "name": "api", "targets": { "build": { "options": { "main": "apps/api/src/main.ts", "tsConfig": "apps/api/tsconfig.app.json" } } } }');
  assert.match(query(target), /# complete:/);
});

test('Nest applies tsconfig paths despite option values newer than the bundled compiler', t => {
  const { edit, query } = project(t, tsconfigPaths);
  const target = 'GET /api/v1/users/:id';
  const expected = query(target);
  assert.match(expected, /guard ThrottleGuard .*\n.*guard AuthGuard .*\n.*guard RolesGuard /, expected);
  // Values a newer tsc accepts and the bundled one rejects, in the inherited config and the entry config.
  edit('tsconfig.base.json', content => content.replace('"target": "es2021"', '"target": "ES2024", "lib": ["es2024", "esnext.disposable"]')
    .replace('"module": "esnext"', '"module": "preserve", "moduleResolution": "bundler", "erasableSyntaxOnly": true'));
  const app = 'apps/api/tsconfig.app.json';
  let current = '"module": "commonjs"';
  for (const [module, version] of [['node20', 'ES2023'], ['node18', 'ES2024'], ['nodenext', 'ESNext'], ['preserve', 'es2024'], ['ESNext', 'ES2023']]) {
    const next = `"module": "${module}", "moduleResolution": "${/^node\d|nodenext/.test(module) ? 'nodenext' : 'bundler'}", "target": "${version}"`;
    edit(app, content => content.replace(current, next).replace('"target": "es2021"', '"noUncheckedSideEffectImports": true'));
    current = next;
    const output = query(target);
    assert.equal(output.replace(/\(index [^)]*\)/, ''), expected.replace(/\(index [^)]*\)/, ''), `${module}/${version}\n${output}`);
    assert.doesNotMatch(output, /# partial: tsconfig/);
  }
  // An option value that decides how an alias resolves and is not understood is reported, and the aliases still apply.
  edit(app, content => content.replace(current, '"moduleResolution": "node22"'));
  const output = query(target);
  assert.match(output, /^# partial: tsconfig moduleResolution value not understood \(apps\/api\/tsconfig\.app\.json:5\)$/m, output);
  assert.match(output, /guard ThrottleGuard .*\n.*guard AuthGuard .*\n.*guard RolesGuard /, output);
});

test('Nest reports an unparseable tsconfig as partial', t => {
  const { edit, query } = project(t, tsconfigPaths);
  edit('tsconfig.base.json', content => content.replace('"baseUrl": ".",', '"baseUrl" ".",'));
  const output = query('GET /api/v1/users/:id');
  assert.match(output, /^# partial: tsconfig unreadable \(tsconfig\.base\.json:\d+\)$/m, output);
  assert.doesNotMatch(output, /# complete:/);
});

test('Nest adds no tsconfig partial for newer option values when no config declares paths', t => {
  const { cwd, edit, query } = project(t);
  const target = 'GET /api/records/member/read';
  const strip = output => output.replace(/\(index [^)]*\)/, '');
  const expected = strip(query(target));
  edit('tsconfig.json', () => '{ "compilerOptions": { "experimentalDecorators": true, "target": "ES2024", "lib": ["ES2024"], ' +
    '"module": "node20", "moduleResolution": "node16", "baseUrl": "./", "strict": true, "erasableSyntaxOnly": true }, "include": ["*.ts"] }');
  fs.writeFileSync(path.join(cwd, 'tsconfig.build.json'), '{ "extends": "./tsconfig.json", "compilerOptions": { "module": "preserve", "target": "ES2023" } }');
  assert.equal(strip(query(target)), expected);
});

const configBootstrap = path.join(__dirname, 'fixtures/nest-config-bootstrap');

test('Nest serves from the application that listens when a config application is closed first', t => {
  const { query } = project(t, configBootstrap);
  golden('nest-config-bootstrap', query('GET /api/v1/items/:id'));
  golden('nest-config-bootstrap-v2', query('POST /api/v2/items'));
  // VERSION_NEUTRAL with a prefix exclusion, controller version lists and a method @Version.
  assert.match(query('GET /health'), /handler src\/health.controller.ts:\d+ HealthController.check\n# complete:/);
  assert.match(query('GET /api/v1/reports'), /# complete:/);
  assert.match(query('GET /api/v2/reports'), /# complete:/);
  assert.match(query('GET /api/v3/reports/latest'), /# complete:/);
  assert.match(query('GET /api/v1/reports/latest'), /0 results/);
  assert.match(query('GET /api/items/:id'), /0 results/);
});

test('Nest keeps several applications partial unless exactly one may serve', t => {
  const { edit, query } = project(t, configBootstrap);
  const target = 'GET /api/v1/items/:id';
  const original = fs.readFileSync(path.join(configBootstrap, 'src/main.ts'), 'utf8');
  const variant = (from, to) => {
    edit('src/main.ts', () => original.replace(from, to));
    return query(target);
  };
  const partial = output => {
    assert.match(output, /# partial: multiple Nest applications \(src\/main.ts:\d+\)/, output);
    assert.doesNotMatch(output, /# complete:/);
  };
  // Two listening applications.
  partial(variant('await bootApp.close();', 'await bootApp.listen(3001);'));
  // The config application passed to an unknown function before close.
  partial(variant('await bootApp.close();', 'inspect(bootApp);\n  await bootApp.close();'));
  // A closed application whose instance escapes.
  partial(variant('await bootApp.close();', '(globalThis as any).boot = bootApp;\n  await bootApp.close();'));
  // Listening in a branch may serve as well.
  partial(variant('await bootApp.close();', 'if (process.env.BOOT) await bootApp.listen(3001);\n  await bootApp.close();'));
  // An application context is not an HTTP application; a never-started application serves nothing.
  assert.match(variant('await NestFactory.create(AppModule);', 'await NestFactory.createApplicationContext(AppModule);'), /# complete:/);
  assert.match(variant('await bootApp.close();', ''), /# complete:/);
});

test('Nest counts applications started by helpers the entry file imports', t => {
  const { cwd, edit, query } = project(t, configBootstrap);
  const ops = body => fs.writeFileSync(path.join(cwd, 'src/ops.ts'), `
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { HealthController } from './health.controller';
import { requestId } from './request-id.middleware';

@Module({ controllers: [HealthController] })
export class OpsModule {}

export async function startOps() {
${body}
}
`);
  // A second listener on another port, started from an imported helper, serves /health with its own middleware.
  ops(`  const app = await NestFactory.create(OpsModule);
  app.use(requestId);
  await app.listen(9090);`);
  edit('src/main.ts', content => content.replace("import { requestId } from './request-id.middleware';",
    "import { startOps } from './ops';").replace('  app.use(requestId);\n', '  await startOps();\n'));
  const repro = query('GET /health');
  assert.match(repro, /# partial: multiple Nest applications/, repro);
  assert.doesNotMatch(repro, /# complete:/);
  // The helper only reads configuration from an application context and closes it.
  ops(`  const context = await NestFactory.createApplicationContext(OpsModule);
  context.get(OpsModule);
  await context.close();`);
  const context = query('GET /health');
  assert.match(context, /handler src\/health.controller.ts:\d+ HealthController.check\n# complete:/, context);
  // A helper application that is created and closed without listening serves nothing either.
  ops(`  const app = await NestFactory.create(OpsModule);
  app.get(OpsModule);
  await app.close();`);
  assert.match(query('GET /health'), /# complete:/);
  // A factory in a script the entry never imports runs in another process.
  ops(`  const app = await NestFactory.create(OpsModule);
  await app.listen(9090);`);
  edit('src/main.ts', content => content.replace("import { startOps } from './ops';", '').replace('  await startOps();\n', ''));
  assert.match(query('GET /health'), /# complete:/);
});

test('Nest keeps an initialized application with an HTTP adapter or a chained listener partial', t => {
  const { cwd, edit, query } = project(t, configBootstrap);
  const original = fs.readFileSync(path.join(configBootstrap, 'src/main.ts'), 'utf8');
  const partial = output => {
    assert.match(output, /# partial: multiple Nest applications/, output);
    assert.doesNotMatch(output, /# complete:/);
  };
  const second = (imports, body) => {
    edit('src/main.ts', () => original.replace("import { AppModule } from './app.module';",
      `import { AppModule } from './app.module';\n${imports}`).replace('  await app.listen(port);\n', `  await app.listen(port);\n${body}\n`));
    return query('GET /health');
  };
  // An operations listener served through its adapter's server (the Nest multiple-servers recipe).
  partial(second("import * as express from 'express';\nimport { createServer } from 'http';\nimport { ExpressAdapter } from '@nestjs/platform-express';",
    `  const server = express();
  const ops = await NestFactory.create(AppModule, new ExpressAdapter(server));
  await ops.init();
  createServer(server).listen(9090);`));
  // A server value or an unreadable options value as the second argument.
  partial(second("import * as express from 'express';",
    `  const server = express();
  const ops = await NestFactory.create(AppModule, server as any);
  await ops.init();`));
  partial(second("import { opsOptions } from './ops-options';",
    `  const ops = await NestFactory.create(AppModule, opsOptions);
  await ops.init();`));
  // A listener chained on another application call.
  partial(second('', `  const ops = await NestFactory.create(AppModule);
  await ops.enableShutdownHooks().listen(9090);`));
  // An initialized application whose init() result is chained or awaited elsewhere.
  partial(second('', `  const ops = await NestFactory.create(AppModule);
  await ops.init().then(started => started.listen(9090));`));
  partial(second('', `  const ops = await NestFactory.create(AppModule);
  await Promise.all([ops.init()]);`));
  // The Firebase recipe beside a local main.ts that listens, with no Nest CLI entry configured.
  edit('src/main.ts', () => original);
  fs.rmSync(path.join(cwd, 'nest-cli.json'));
  edit('package.json', content => content.replace('"scripts":{"start":"nest start"}', '"main":"lib/index.js","scripts":{"start":"npm run shell"}'));
  const firebase = body => fs.writeFileSync(path.join(cwd, 'src/index.ts'), `
import * as express from 'express';
import * as functions from 'firebase-functions';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { AppModule } from './app.module';

const server = express();

export const createNestServer = async (expressInstance: express.Express) => {
  const app = await NestFactory.create(AppModule, new ExpressAdapter(expressInstance));
${body}
};

createNestServer(server).then(() => console.log('Nest Ready'));
export const api = functions.https.onRequest(server);
`);
  firebase('  return app.init();');
  partial(query('GET /api/v1/items/:id'));
  firebase('  await app.init();');
  partial(query('GET /api/v1/items/:id'));
  // The same lambda handler with a serverless-express wrapper.
  fs.rmSync(path.join(cwd, 'src/index.ts'));
  edit('package.json', content => content.replace('"main":"lib/index.js","scripts":{"start":"npm run shell"}', '"scripts":{"start":"node -r dotenv/config dist/main"}'));
  fs.writeFileSync(path.join(cwd, 'src/lambda.ts'), `
import serverlessExpress from '@vendia/serverless-express';
import * as express from 'express';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { AppModule } from './app.module';

let cached: any;
export const handler = async (event: any, context: any) => {
  if (!cached) {
    const expressApp = express();
    const app = await NestFactory.create(AppModule, new ExpressAdapter(expressApp));
    await app.init();
    cached = serverlessExpress({ app: expressApp });
  }
  return cached(event, context);
};
`);
  partial(query('GET /api/v1/items/:id'));
});

test('Nest does not count a listener reached through a provider as the application listening', t => {
  const { cwd, edit, query } = project(t, configBootstrap);
  fs.writeFileSync(path.join(cwd, 'src/ops.ts'), `
import { CanActivate, Injectable, Module } from '@nestjs/common';
import { HealthController } from './health.controller';

@Injectable()
export class OpsGuard implements CanActivate {
  canActivate() { return true; }
}

@Injectable()
export class OpsServer {
  listen(port: number) { return port; }
}

@Module({ controllers: [HealthController], providers: [OpsServer] })
export class OpsModule {}
`);
  // Two applications that only initialize; the operations one starts a listener of its own.
  const variant = body => {
    edit('src/main.ts', () => `import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { OpsGuard, OpsModule, OpsServer } from './ops';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  await app.init();
  const ops = await NestFactory.create(OpsModule);
  ops.useGlobalGuards(new OpsGuard());
  await ops.init();
${body}
}
bootstrap();
`);
    return query('GET /health');
  };
  const partial = output => {
    assert.match(output, /# partial: multiple Nest applications/, output);
    assert.doesNotMatch(output, /# complete:|OpsGuard/, output);
  };
  partial(variant('  ops.get(OpsServer).listen(9090);'));
  partial(variant('  await ops.resolve(OpsServer).then(server => server.listen(9090));'));
  partial(variant('  ops.select(OpsModule).get(OpsServer).listen(9090);'));
  partial(variant('  const server = ops.get(OpsServer);\n  server.listen(9090);'));
  partial(variant('  ops.getHttpAdapter().listen(9090);'));
  // Listening directly on the application, or through calls that return it, still selects it.
  for (const body of ['  await ops.listen(9090);', '  await ops.enableShutdownHooks().listen(9090);']) {
    const output = variant(body);
    assert.match(output, /guard OpsGuard/, output);
    assert.doesNotMatch(output, /multiple Nest applications/, output);
  }
});

test('Nest ignores a docs emitter application that only initializes, in a branch exclusive with the server', t => {
  const { cwd, edit, query } = project(t, configBootstrap);
  const original = fs.readFileSync(path.join(configBootstrap, 'src/main.ts'), 'utf8');
  fs.mkdirSync(path.join(cwd, 'src/tools'));
  // The docs module imports a library module the index does not resolve.
  const emitter = body => fs.writeFileSync(path.join(cwd, 'src/tools/emit-docs.ts'), `
import * as fs from 'fs';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocsKitModule } from '@acme/docs-kit';

@Injectable()
export class DocsService {
  build() { return '{}'; }
}

@Module({ imports: [DocsKitModule], providers: [DocsService] })
export class DocsModule {}

export async function emitDocs() {
  try {
    const app = await NestFactory.create(DocsModule);
${body}
  } catch (error) {
    console.error(error);
  }
}
`);
  const main = branches => edit('src/main.ts', () => original
    .replace("import { requestId } from './request-id.middleware';",
      "import { requestId } from './request-id.middleware';\nimport { emitDocs } from './tools/emit-docs';")
    .replace(/\nbootstrap\(\);\n$/, `\n${branches}\n`));
  const answered = () => {
    for (const [target, handler] of [['GET /health', 'HealthController.check'], ['GET /api/v1/items/:id', 'ItemsController.findOne']]) {
      const output = query(target);
      assert.match(output, new RegExp(`src/main.ts:\\d+ middleware requestId [^\\n]*\\n(?:.*\\n)*handler src/[\\w.]+:\\d+ ${handler}\\n`), output);
      assert.doesNotMatch(output, /0 results|multiple Nest applications|emit-docs/, output);
    }
  };
  emitter(`    await app.init();
    const doc = app.get(DocsService).build();
    fs.writeFileSync('openapi.json', doc);`);
  main('if (process.env.EMIT_DOCS) {\n  emitDocs();\n} else {\n  bootstrap();\n}');
  answered();
  main('if (!process.env.EMIT_DOCS) {\n  bootstrap();\n} else {\n  emitDocs();\n}');
  answered();
  // Closed after reading, or never closed: still not serving.
  emitter(`    await app.init();
    fs.writeFileSync('openapi.json', app.get(DocsService).build());
    await app.close();`);
  answered();
  const partial = () => {
    const output = query('GET /health');
    assert.match(output, /# partial: multiple Nest applications/, output);
    assert.doesNotMatch(output, /# complete:/);
  };
  // An emitter that also listens, or hands its instance to an unknown function, may serve.
  emitter(`    await app.init();
    await app.listen(8081);`);
  partial();
  emitter(`    await app.init();
    publish(app);`);
  partial();
  emitter(`    await app.init();
    fs.writeFileSync('openapi.json', JSON.stringify(app.getHttpAdapter().getInstance()));`);
  partial();
});

test('Gin finds the engine of the one cobra subcommand that serves it, without unrelated command noise', t => {
  const { query, edit, cwd } = wasmProject(t, 'gin-cobra-cli');
  const original = file => fs.readFileSync(path.join(__dirname, 'fixtures/gin-cobra-cli', file), 'utf8');
  const restore = file => fs.writeFileSync(path.join(cwd, file), original(file));
  const names = output => [...output.matchAll(/^\d+ \S+ [a-z-]+ (.+?) \[/gm)].map(match => match[1]);
  const items = query('GET /v2/items');
  golden('gin-cobra-cli-v2-items', items);
  assert.deepEqual(names(items), ['gin.Logger', 'gin.Recovery', 'cors.New(cors.Config{AllowOrigins: s.cfg.CORSOrigins})',
    'middleware.RequestID()', 'middleware.RateLimit(100)', 'middleware.Audit']);
  const remove = query('DELETE /api/v1/items/7');
  golden('gin-cobra-cli-delete', remove);
  assert.deepEqual(names(remove), ['gin.Logger', 'gin.Recovery', 'cors.New(cors.Config{AllowOrigins: s.cfg.CORSOrigins})',
    'middleware.RequestID()', 'middleware.Auth(s.store)', 'middleware.RequireRole("admin")', 'middleware.Audit']);
  for (const output of [items, remove, query('GET /healthz')]) {
    // The anchored search finds only the web command; the forward search (the reference) cannot rule out the others
    // and ties its command selection partial to the route. The anchored answer is not more confident: same layers,
    // partial.
    assert.match(output, /^# partial: cobra command selection unresolved: 4 commands may register routes/m, output);
    assert.doesNotMatch(output, /^# complete/m, output);
    assert.match(output, /cobra "web" RunE > srv\.Start\(\) at cmd\/web\.go:14 > s\.router\(\) at internal\/httpapi\/server\.go:28/, output);
  }

  // A flag the root pre-run hook binds gates a middleware: the gate keeps the chain partial.
  edit('internal/config/config.go', source => source + '\nvar Metrics bool\n');
  edit('cmd/root.go', source => source.replace('\trootCmd.AddCommand(', '\trootCmd.PersistentFlags().BoolVar(&config.Metrics, "metrics", false, "export metrics")\n\trootCmd.AddCommand('));
  edit('internal/httpapi/router.go', source => source.replace('\tr.Use(middleware.RequestID())\n',
    '\tr.Use(middleware.RequestID())\n\tif config.Metrics {\n\t\tr.Use(middleware.Audit)\n\t}\n')
    .replace('import (', 'import (\n\t"example.com/fleetctl/internal/config"'));
  const gated = query('GET /healthz');
  assert.doesNotMatch(gated, /^# complete/m, gated);
  assert.match(gated, /^# partial: .*(?:conditional registration|config).*internal\/httpapi\/router\.go/m, gated);
  for (const file of ['internal/config/config.go', 'cmd/root.go', 'internal/httpapi/router.go']) restore(file);

  // A second command building its own engine for the same path: which one runs depends on os.Args.
  fs.writeFileSync(path.join(cwd, 'cmd/admin.go'), 'package cmd\n\nimport (\n\t"github.com/gin-gonic/gin"\n\t"github.com/spf13/cobra"\n)\n\n' +
    'var adminCmd = &cobra.Command{\n\tUse: "admin",\n\tRunE: func(cmd *cobra.Command, args []string) error {\n\t\tr := gin.New()\n' +
    '\t\tr.Use(gin.Recovery())\n\t\tr.GET("/healthz", func(c *gin.Context) { c.Status(204) })\n\t\treturn r.Run(":9090")\n\t},\n}\n');
  edit('cmd/root.go', source => source.replace('versionCmd)', 'versionCmd, adminCmd)'));
  const health = query('GET /healthz');
  assert.match(health, /^# partial: routes of 2 CLI commands match; shown for the server command "web" \("admin" not shown\)/m, health);
  assert.match(health, /^# partial: cobra command selection unresolved: \d commands may register routes/m, health);
  assert.doesNotMatch(health, /^# complete/m, health);
  fs.rmSync(path.join(cwd, 'cmd/admin.go'));
  restore('cmd/root.go');

  // A callback handed to sync.Once that registers on the engine is not followed: the answer stays partial.
  edit('internal/httpapi/router.go', source => source.replace('\treturn r\n}', '\tdebugOnce.Do(func() { r.Use(middleware.Audit) })\n\treturn r\n}\n\nvar debugOnce sync.Once')
    .replace('import (', 'import (\n\t"sync"'));
  const once = query('GET /v2/items');
  assert.match(once, /^# partial: Gin registration function func literal at internal\/httpapi\/router\.go:\d+ passed to debugOnce\.Do unresolved/m, once);
  assert.doesNotMatch(once, /^# complete/m, once);
  restore('internal/httpapi/router.go');

  // A worker callback that does reach the engine (a goroutine restarting the server) is followed or named.
  edit('cmd/worker.go', source => source.replace('\tgo func() {\n\t\t<-stop\n', '\tgo func() {\n\t\t<-stop\n\t\t_ = httpapi.NewServer(config.Current()).Start()\n')
    .replace('import (', 'import (\n\t"example.com/fleetctl/internal/httpapi"'));
  const restart = query('GET /v2/items');
  assert.doesNotMatch(restart, /^# complete/m, restart);
  assert.match(restart, /commands may register routes/, restart);
});

test('Gin follows the urfave/cli Action that serves the engine and keeps such an app partial', t => {
  const { query } = wasmProject(t, 'gin-urfave-cli');
  const hooks = query('POST /hooks/github');
  golden('gin-urfave-cli-hooks', hooks);
  assert.deepEqual([...hooks.matchAll(/^\d+ \S+ [a-z-]+ (.+?) \[/gm)].map(match => match[1]),
    ['gin.Recovery()', 'api.requestLog()', 'api.verify(a.cfg.Secret)']);
  assert.match(hooks, /^handler internal\/api\/api\.go:\d+ API\.receive$/m, hooks);
  assert.match(hooks, /cli "serve" Action > api\.New\(settings\.Get\(\)\)\.Run\(\)/, hooks);
  // The forward search (the reference) cannot rule out the other commands: the answer keeps its selection partial.
  assert.match(hooks, /^# partial: urfave\/cli command hooks and flag callbacks not verified \(cmd\/relay\/main\.go:10\)$/m, hooks);
  assert.match(hooks, /^# partial: CLI command selection unresolved/m, hooks);
  assert.doesNotMatch(hooks, /^# complete/m, hooks);
});

test('Gin follows a flag-dispatched subcommand to its engine and ignores the others', t => {
  const output = goProject(t, 'package main\n\nimport (\n\t"os"\n\t"sync"\n\t"time"\n\n\t"github.com/gin-gonic/gin"\n)\n\n' +
    'type Worker struct{ n int }\n\nfunc (w *Worker) Run() { w.step(0) }\nfunc (w *Worker) step(i int) { if i < w.n { w.step(i + 1) } }\n\n' +
    'type Server struct{ addr string }\n\nfunc (s *Server) Run() error {\n\tr := gin.New()\n\tr.Use(gin.Recovery())\n' +
    '\tr.GET("/ping", func(c *gin.Context) { c.Status(204) })\n\treturn r.Run(s.addr)\n}\n\n' +
    'func work() {\n\tw := &Worker{n: 3}\n\tvar once sync.Once\n\tonce.Do(func() { w.Run() })\n\tgo w.Run()\n' +
    '\ttime.AfterFunc(time.Second, func() { w.Run() })\n}\n\n' +
    'func main() {\n\tswitch os.Args[1] {\n\tcase "serve":\n\t\t_ = (&Server{addr: ":8080"}).Run()\n\tcase "work":\n\t\twork()\n\t}\n}\n')('GET /ping');
  assert.match(output, /^1 main\.go:\d+ engine-middleware gin\.Recovery\(\)/m, output);
  assert.match(output, /^# complete: indexed backend chains$/m, output);
});

test('Gin keeps the routes of a cobra app whose command selection the call graph cannot decide', t => {
  // A cobra root adds package-level StartCmd values of three packages. The migrate command runs an Execute the call
  // graph cannot type (a Runner from a map), so it may run a command tree, and reads the engine registry before the
  // server command sets it; text/template Execute calls are not commands. The engine-anchored search loses every
  // receiver there; the forward search from main is used instead and the selection stays partial.
  const { query } = wasmProject(t, 'gin-cobra-pkgcmds');
  const user = query('GET /api/v1/sys-user/1');
  assert.match(user, /^# route: app\/router\/router\.go:\d+ GET \/api\/v1\/sys-user\/:id$/m, user);
  assert.match(user, /cobra "server" RunE > run\(\) at cmd\/api\/server\.go:\d+ > f\(\) at cmd\/api\/server\.go:\d+ > registerUserRouter\(v1\)/, user);
  assert.match(user, /^1 cmd\/api\/server\.go:\d+ engine-middleware gin\.Recovery\(\)/m, user);
  assert.match(user, /^handler app\/apis\/apis\.go:\d+ User\.Get$/m, user);
  assert.match(user, /^# partial: cobra command selection unresolved: /m, user);
  assert.doesNotMatch(user, /^# complete/m, user);
  // text/template Execute calls are not commands (version's helper does build one).
  assert.doesNotMatch(user, /receiver unresolved|t1\.Execute|t2\.Execute is not/, user);
  for (const route of ['GET /health', 'GET /api/v1/post', 'DELETE /api/v1/role/3']) {
    const output = query(route);
    assert.match(output, /^handler app\/apis\/apis\.go:\d+ /m, output);
    assert.doesNotMatch(output, /0 results|receiver unresolved/, output);
  }
});

test('Gin keeps every route the forward search finds when the engine-anchored search loses the registry engine', t => {
  // The server subcommand builds the engine and stores it in a module registry whose getter reads it through a helper;
  // router packages fetch it with a type switch or a type assertion, and route groups come from functions init() appends
  // to package-level slices, applied in a loop to v1 := r.Group("/api/v1"). The anchored search does not follow the
  // getter's helper and leaves every receiver unresolved; the forward search from main resolves them. The answer is the
  // forward search's (the output before the engine-anchored search existed), with no unresolved receiver left.
  const { query } = wasmProject(t, 'gin-admin-registry');
  const routes = ['GET /health', 'GET /info', 'POST /api/v1/login', 'GET /api/v1/sys-user/1', 'PUT /api/v1/sys-api/2', 'GET /api/v1/sys-user/1/x'];
  golden('gin-admin-registry', routes.map(query).join('----\n'));
});

test('Gin leaves a struct value prefix unknown when a skipped pointer-receiver method or closure may write it', t => {
  // options.Default() and config.Default() return structs by value; opts.AddFlags(fs) and cfg.LoadEnv() have pointer
  // receivers and may overwrite PathPrefix / BasePath. Neither can reach Gin, so the engine-anchored search skips them.
  // Their writes make the prefixes unknown: the admin group's path is not "/api", so GET /api/stats stays ambiguous with
  // /:section/stats instead of a complete answer through adminAuth().
  const { query } = wasmProject(t, 'gin-value-config');
  const stats = query('GET /api/stats');
  assert.match(stats, /^# ambiguous wrappers GET \/api\/stats : 2 results/m, stats);
  assert.match(stats, /^route main\.go:27 GET \/:section\/stats$/m, stats);
  assert.match(stats, /^route main\.go:26 GET \/<\?>\/stats$/m, stats);
  assert.doesNotMatch(stats, /GET \/api\/stats$|adminAuth|^# complete/m, stats);
  // The struct is handed on by value to setupRouter, which groups on cfg.BasePath.
  const items = query('GET /svc/items');
  assert.match(items, /^# route: main\.go:36 GET \/<\?>\/items$/m, items);
  assert.match(items, /^# partial: prefix unresolved: cfg\.BasePath/m, items);
  assert.doesNotMatch(items, /^# complete/m, items);
  // A skipped closure called as a statement assigns the captured prefix: the two searches disagree on the path.
  const ping = query('GET /v2/ping');
  assert.match(ping, /^# partial: Gin engine-anchored and forward searches disagree on this route's path \(main\.go:29\)$/m, ping);
  assert.doesNotMatch(ping, /^# complete/m, ping);
  assert.match(query('GET /v1/ping'), /0 results/);
  // A pointer-receiver method that only reads its receiver (stable.Log()) leaves the value resolved.
  const health = query('GET /v1/health');
  assert.match(health, /^# route: main\.go:30 GET \/v1\/health$/m, health);
  assert.match(health, /^# complete: indexed backend chains$/m, health);
});

test('Gin merge treats different paths at one registration site as a disagreement, not two routes', () => {
  const { outputFiles } = require('esbuild').buildSync({
    entryPoints: [path.join(__dirname, '../src/core/frameworks/backend/gin/GinMerge.ts')],
    bundle: true, packages: 'external', platform: 'node', write: false
  });
  const module = { exports: {} };
  new Function('module', 'require', outputFiles[0].text)(module, require);
  const { merge } = module.exports;
  const layer = { file: 'main.go', line: 5, kind: 'engine-middleware', name: 'gin.Recovery()', scope: 'app' };
  const auth = { file: 'main.go', line: 9, kind: 'group-middleware', name: 'adminAuth()', scope: 'group' };
  const endpoint = (id, rawPath, line, chain, handler = 'stats') => ({ id, method: 'GET', path: rawPath, rawPath,
    handler: { file: 'main.go', line: 30, name: handler }, site: { file: 'main.go', line }, chain });
  const index = (endpoints, layers) => ({ framework: 'gin', revision: 0, version: {}, layers, endpoints, issues: [], notes: [] });
  // Same site main.go:10: the anchored search resolved "/api", the forward search left the prefix unknown.
  const anchored = index([endpoint(0, '/api/stats', 10, [0, 1]), endpoint(1, '/health', 11, [0])], [layer, auth]);
  const forward = index([endpoint(0, '/<?>/stats', 10, [0, 1]), endpoint(1, '/health', 11, [0])], [layer, auth]);
  forward.issues.push({ file: 'main.go', line: 9, reason: 'prefix unresolved: opts.PathPrefix', endpoints: [0] });
  const merged = merge(anchored, forward, []);
  assert.deepEqual(merged.endpoints.map(e => `${e.rawPath} ${e.site.line}`), ['/<?>/stats 10', '/health 11']);
  const partials = merged.issues.filter(issue => issue.endpoints?.includes(0)).map(issue => issue.reason);
  assert.ok(partials.includes('Gin engine-anchored and forward searches disagree on this route\'s path'), partials.join('\n'));
  assert.ok(partials.includes('prefix unresolved: opts.PathPrefix'), partials.join('\n'));
  assert.ok(!merged.issues.some(issue => issue.endpoints?.includes(1)), JSON.stringify(merged.issues));
  // A path only the anchored search has at a site the forward search reached is dropped too.
  const extra = merge(index([endpoint(0, '/a/x', 10, [0]), endpoint(1, '/b/x', 10, [0])], [layer]),
    index([endpoint(0, '/a/x', 10, [0])], [layer]), []);
  assert.deepEqual(extra.endpoints.map(e => e.rawPath), ['/a/x']);
  assert.ok(extra.issues.some(issue => /disagree on this route's path/.test(issue.reason)));
  // The same paths at every site, with the same chains: the anchored answer stands alone.
  assert.equal(merge(anchored, index(anchored.endpoints.map(e => ({ ...e })), [layer, auth]), []), anchored);
  // One anchored chain matching one of two forward chains at a site: the forward routes stand, with their partials.
  const both = index([endpoint(0, '/h', 12, [0, 1]), endpoint(1, '/h', 12, [0])], [layer, auth]);
  both.issues.push({ file: 'main.go', line: 3, reason: 'cobra command selection unresolved: 2 commands may register routes' });
  const one = merge(index([endpoint(0, '/h', 12, [0])], [layer]), both, []);
  assert.equal(one.endpoints.length, 2);
  assert.ok(one.issues.some(issue => /command selection/.test(issue.reason) && !issue.endpoints), JSON.stringify(one.issues));
  assert.equal(one.issues.filter(issue => /disagree on this route's chain/.test(issue.reason)).length, 2);
  // An extra anchored chain next to the matching one is a disagreement too.
  const more = merge(both, index([endpoint(0, '/h', 12, [0])], [layer]), []);
  assert.deepEqual(more.endpoints.map(e => e.chain.length), [1]);
  assert.ok(more.issues.some(issue => /disagree on this route's chain/.test(issue.reason)));
  // Same layer name, different definition: not the same chain.
  const moved = merge(index([endpoint(0, '/h', 12, [0])], [{ ...layer, def: ['mw.go', 3] }]),
    index([endpoint(0, '/h', 12, [0])], [{ ...layer, def: ['mw.go', 9] }]), []);
  assert.deepEqual(moved.layers.map(l => l.def), [['mw.go', 9]]);
  // A forward partial tied to the route that the anchored search drops: the forward route stands.
  const tied = index([endpoint(0, '/h', 12, [0])], [layer]);
  tied.issues.push({ file: 'main.go', line: 12, reason: 'handler value unresolved', endpoints: [0] });
  assert.ok(merge(index([endpoint(0, '/h', 12, [0])], [layer]), tied, []).issues.some(issue => /handler value/.test(issue.reason)));
  // Past its budget the anchored answer is not used at all.
  const spent = index([], []);
  spent.issues.push({ file: 'a.go', line: 1, reason: 'Gin registration analysis budget exceeded' });
  assert.equal(merge(spent, both, []), both);
  // A site only the anchored search reached: dropped, unless the forward search left it unresolved, then partial.
  const fwd = index([endpoint(0, '/h', 12, [0])], [layer]);
  const anc = index([endpoint(0, '/h', 12, [0]), endpoint(1, '/x', 20, [0])], [layer]);
  assert.deepEqual(merge(anc, fwd, []).endpoints.map(e => e.rawPath), ['/h']);
  fwd.issues.push({ file: 'main.go', line: 20, reason: 'Gin receiver unresolved: r' });
  const saved = merge(anc, fwd, []);
  assert.deepEqual(saved.endpoints.map(e => e.rawPath), ['/h', '/x']);
  assert.ok(saved.issues.some(issue => /found only by the engine-anchored search/.test(issue.reason) && issue.endpoints?.includes(1)));
});

test('Gin keeps the forward answer when the anchored search finds only one of the commands registering a route', t => {
  // The default cobra command's RunE is a method delegating through a function field; the "dev" command is a literal.
  // Both call serve(), which registers GET /health with or without BasicAuth. The anchored search follows only the dev
  // command; its chain matches one of the two forward chains at main.go:18. The site's chains differ as a set, so the
  // forward answer (default command, with BasicAuth, and the command ambiguity) stands, partial.
  const { query } = wasmProject(t, 'gin-cobra-delegate');
  const health = query('GET /health');
  assert.match(health, /^1 main\.go:16 engine-middleware gin\.Recovery\(\)/m, health);
  assert.match(health, /^2 main\.go:17 engine-middleware gin\.BasicAuth/m, health);
  assert.match(health, /^# partial: cobra command selection unresolved: 2 commands may register routes/m, health);
  assert.match(health, /^# partial: Gin engine-anchored and forward searches disagree on this route's chain \(main\.go:18\)$/m, health);
  assert.doesNotMatch(health, /^# complete/m, health);
});

test('Gin builds the call graph of several mains sharing an engine constructor with deep recursive chains', t => {
  const { query, cwd } = wasmProject(t, 'gin-multi-main');
  // A 6000-deep chain of helpers ending in a cycle back to its start and into a recursive tree walk, reached from every
  // main; mutually recursive router methods, a recursive closure and an interface method set are in the fixture.
  const chain = 6000;
  const lines = ['package walk\n\ntype Node struct{ Kids []Node }\n\nfunc Tree(n Node, d int) int {\n\ts := d\n' +
    '\tfor _, k := range n.Kids {\n\t\ts += Tree(k, d+1)\n\t}\n\treturn s + f0(d)\n}\n'];
  for (let i = 0; i < chain; i++) {
    const next = i + 1 < chain ? `f${i + 1}(n + 1)` : 'f0(n + 1) + Tree(Node{}, n)';
    lines.push(`func f${i}(n int) int {\n\tif n > ${i} {\n\t\treturn g${i % 50}(n)\n\t}\n\treturn ${next}\n}\n`);
  }
  for (let i = 0; i < 50; i++) lines.push(`func g${i}(n int) int {\n\tif n%2 == 0 {\n\t\treturn g${(i + 1) % 50}(n / 2)\n\t}\n\treturn n\n}\n`);
  fs.writeFileSync(path.join(cwd, 'internal/walk/walk.go'), lines.join('\n'));
  const users = query('GET /api/v1/users/1');
  assert.doesNotMatch(users, /failed|Maximum call stack/, users);
  assert.match(users, /^# ambiguous wrappers GET \/api\/v1\/users\/1 : 3 results/m, users);
  assert.equal([...users.matchAll(/^route internal\/router\/router\.go:\d+ GET \/api\/v1\/users\/:id$/gm)].length, 3, users);
  // Recursion in route registration is named; the helper chain cannot reach Gin and adds nothing.
  assert.match(users, /^# partial: recursive Gin registration call/m, users);
  assert.doesNotMatch(users, /walk\.go/, users);

  // Struct types embedding each other 300 deep, the innermost holding the engine: the type lookups stop at their depth
  // limit, every call is followed and the answer is partial instead of failing.
  const types = ['package router\n\nimport "github.com/gin-gonic/gin"\n\ntype E0 struct{ R *gin.Engine }\n'];
  for (let i = 1; i < 300; i++) types.push(`type E${i} struct{ E${i - 1} }\n`);
  types.push('func Deep(e *gin.Engine) {\n\tv := E299{}\n\tv.R = e\n\tv.R.GET("/deep", ping)\n}\n');
  fs.writeFileSync(path.join(cwd, 'internal/router/deep.go'), types.join('\n'));
  fs.writeFileSync(path.join(cwd, 'common/engine.go'), fs.readFileSync(path.join(cwd, 'common/engine.go'), 'utf8')
    .replace('\trt.Register(e)\n', '\trt.Register(e)\n\trouter.Deep(e)\n'));
  const deep = query('GET /deep');
  assert.doesNotMatch(deep, /failed|Maximum call stack/, deep);
  assert.equal([...deep.matchAll(/^route internal\/router\/deep\.go:\d+ GET \/deep$/gm)].length, 3, deep);
  // Past its budget the anchored search is not used: the forward answer stands, partial.
  assert.match(deep, /^# partial: /m, deep);
  assert.doesNotMatch(deep, /^# complete/m, deep);
});

test('A catch-all route is only a fallback candidate while route registrations are unresolved', t => {
  const { edit, query } = project(t, path.join(__dirname, 'fixtures/nest-catchall'));
  // The controllers spread folds at an unset environment: the real handler answers, partial for the assumption.
  const items = query('GET /v2/items');
  assert.match(items, /^handler main.ts:\d+ ItemsController.list$/m);
  assert.match(items, /^# partial: controllers assume process.env.DISABLE_ITEMS unset \(main.ts:\d+\)$/m);
  assert.doesNotMatch(items, /# complete:|NotFoundController/);
  // A condition that cannot be folded leaves the controllers unresolved: the catch-all is not the handler.
  edit('main.ts', content => content.replace("process.env.DISABLE_ITEMS === 'true'", 'flags().items'));
  const unresolved = query('GET /v2/items');
  assert.match(unresolved, /^# fallback candidate: main.ts:\d+ NotFoundController.missing \(registered as catch-all \* \/v2\/\* at main.ts:\d+; unresolved routes may match first\)$/m);
  assert.match(unresolved, /^# partial: handler unresolved: only a catch-all route matched while routes are unresolved \(main.ts:\d+\)$/m);
  assert.doesNotMatch(unresolved, /^handler |^# route:|# complete:/m);
  // Fully resolved, the catch-all is the genuine answer for an unknown path.
  edit('main.ts', content => content.replace(/controllers: \[\.\.\..*\],/, 'controllers: [ItemsController],'));
  const fallback = query('GET /v2/other');
  assert.match(fallback, /^handler main.ts:\d+ NotFoundController.missing$/m);
  assert.doesNotMatch(fallback, /fallback candidate|handler unresolved/);
  assert.match(query('GET /v2/items'), /^handler main.ts:\d+ ItemsController.list$/m);
});

test('Gin keeps only app-wide layers when only a catch-all matches beside an unresolved registration call', t => {
  const { query, edit } = wasmProject(t, 'gin-cond');
  edit('main.go', source => source.replace('var LOG []string', 'var LOG []string\n\nvar hook func(*gin.Engine)')
    .replace('\tg.GET("/after", Endpoint)\n', '\tg.GET("/after", Endpoint)\n\tg.GET("/v2/*any", Endpoint)\n\thook(g)\n'));
  const output = query('GET /v2/x/y');
  assert.match(output, /^# fallback candidate: main.go:\d+ Endpoint \(registered as catch-all GET \/v2\/\*any at main.go:\d+; unresolved routes may match first\)$/m);
  assert.match(output, /^# partial: handler unresolved: only a catch-all route matched while routes are unresolved \(main.go:\d+\)$/m);
  assert.doesNotMatch(output, /^handler |Optional/m);
  assert.match(output, /^1 main.go:\d+ engine-middleware Always /m);
});

test('Gin keeps a prefixed catch-all as the handler of a resolved group beside adapter-wide hints', t => {
  const { query, edit } = wasmProject(t, 'gin-cond');
  edit('main.go', source => source.replace('\t"strings"\n', '\t"net/http"\n\t"strings"\n\t"sync"\n')
    .replace('var LOG []string', 'var LOG []string\n\nvar once sync.Once\n\nfunc extra(g *gin.Engine) { g.GET("/extra2", Endpoint) }\n\n' +
      'func walk(g *gin.Engine, n int) {\n\tg.GET("/walk", Endpoint)\n\tif n > 0 {\n\t\twalk(g, n-1)\n\t}\n}')
    .replace('\tg.GET("/after", Endpoint)\n', '\tg.GET("/after", Endpoint)\n' +
      '\tproxy := g.Group("/proxy")\n\tproxy.Use(Verbose, Late)\n\tproxy.POST("/*proxyPath", gin.WrapH(http.NotFoundHandler()))\n' +
      '\tonce.Do(func() { extra(g) })\n\twalk(g, 2)\n'));
  // Adapter-wide hints: a registration function handed to an unknown call, a recursive registration call.
  const missing = query('GET /nothing');
  assert.match(missing, /^# partial: Gin registration function .* passed to once.Do unresolved/m, missing);
  assert.match(missing, /^# partial: recursive Gin registration call/m, missing);
  const output = query('POST /proxy/message:send');
  assert.match(output, /^6 main.go:\d+ group-middleware Late /m, output);
  assert.match(output, /^# route: main.go:\d+ POST \/proxy\/\*proxyPath$/m, output);
  assert.match(output, /^handler main.go:\d+ gin.WrapH\(http.NotFoundHandler\(\)\)$/m, output);
  assert.doesNotMatch(output, /fallback candidate|handler unresolved/, output);
  // An unresolved registration call on the proxy group itself may add routes the catch-all would shadow.
  edit('main.go', source => source.replace('var once sync.Once', 'var once sync.Once\n\nvar hook func(*gin.RouterGroup)')
    .replace('\tproxy.Use(Verbose, Late)\n', '\tproxy.Use(Verbose, Late)\n\thook(proxy)\n'));
  assert.match(query('POST /proxy/message:send'), /^# fallback candidate: main.go:\d+ gin.WrapH/m);
});

test('A catch-all under a literal prefix keeps its handler beside unrelated unresolved registrations', t => {
  // Gin: a proxy group catch-all; a library registers its routes under its own literal prefix only.
  const gin = wasmProject(t, 'gin-cond');
  gin.edit('main.go', source => source.replace('\t"strings"\n', '\t"net/http"\n\t"strings"\n')
    .replace('var LOG []string', 'var LOG []string\n\nvar register func(*gin.Engine, string)')
    .replace('\tg.GET("/after", Endpoint)\n', '\tg.GET("/after", Endpoint)\n' +
      '\tproxy := g.Group("/proxy")\n\tproxy.Use(Verbose, Late)\n\tproxy.POST("/*proxyPath", gin.WrapH(http.NotFoundHandler()))\n' +
      '\tg.GET("/api/*rest", Endpoint)\n\tregister(g, "/api/debug/pprof")\n'));
  const proxied = gin.query('POST /proxy/message:send');
  assert.match(proxied, /^# route: main.go:\d+ POST \/proxy\/\*proxyPath$/m, proxied);
  assert.match(proxied, /^6 main.go:\d+ group-middleware Late /m, proxied);
  assert.match(proxied, /^handler main.go:\d+ gin.WrapH\(http.NotFoundHandler\(\)\)$/m, proxied);
  assert.doesNotMatch(proxied, /fallback candidate|handler unresolved/, proxied);
  // A catch-all whose prefix overlaps the library's may be shadowed by its routes.
  assert.match(gin.query('GET /api/debug/pprof/heap'), /^# fallback candidate: main.go:\d+ Endpoint \(registered as catch-all GET \/api\/\*rest/m);

  // FastAPI: a typed path parameter after literal segments, beside an unrelated APIRouter subclass issue.
  const fastapi = wasmProject(t, 'fastapi-router-factories');
  fs.writeFileSync(path.join(fastapi.cwd, 'app/routers/pools.py'), 'from fastapi import APIRouter\n\nrouter = APIRouter(prefix="/pools")\n\n\n' +
    '@router.get("/{pool_name:path}")\ndef get_pool(pool_name: str):\n    return {}\n');
  fastapi.edit('app/routing.py', text => text.replace(/    def __init__\(self, \*\*kwargs\):\n/,
    '    def add_api_route(self, path, endpoint, **kwargs):\n        super().add_api_route(path.rstrip("/"), endpoint, **kwargs)\n\n    def __init__(self, **kwargs):\n'));
  fastapi.edit('app/main.py', text => text.replace('from .routers import staff', 'from .routers import pools, staff')
    .replace('app.include_router(staff.router, prefix="/api/v1")',
      'app.include_router(staff.router, prefix="/api/v1")\napp.include_router(pools.router, prefix="/api/v2")\n' +
      'app.mount("/auth", LegacyASGI())') + '\n\n@app.get("/{full_path:path}")\ndef spa(full_path: str):\n    return {}\n');
  // A router of a subclass overriding a registration member: that issue concerns its known routes, not unknown ones.
  fastapi.edit('app/routing.py', text => text + '\n\nclass MyRouter(APIRouter):\n    def api_route(self, path, **kwargs):\n' +
    '        return super().api_route(path, **kwargs)\n');
  fs.writeFileSync(path.join(fastapi.cwd, 'app/routers/items.py'), 'from ..routing import MyRouter\n\nr = MyRouter(prefix="/items")\n\n\n' +
    '@r.get("/{item_id:path}")\ndef get_item(item_id: str):\n    return {}\n');
  fastapi.edit('app/main.py', text => text.replace('from .routers import pools, staff', 'from .routers import items, pools, staff')
    .replace('app.include_router(pools.router, prefix="/api/v2")\n', 'app.include_router(pools.router, prefix="/api/v2")\napp.include_router(items.r, prefix="/api/v3")\n'));
  const item = fastapi.query('GET /api/v3/items/x');
  assert.match(item, /^# route: app\/routers\/items.py:\d+ GET \/api\/v3\/items\/:item_id$/m, item);
  assert.match(item, /^1 app\/main.py:\d+ middleware GZipMiddleware/m, item);
  assert.match(item, /^handler app\/routers\/items.py:\d+ get_item$/m, item);
  assert.doesNotMatch(item, /fallback candidate|handler unresolved/, item);
  const pool = fastapi.query('GET /api/v2/pools/x');
  assert.match(pool, /^# route: app\/routers\/pools.py:\d+ GET \/api\/v2\/pools\/:pool_name$/m, pool);
  assert.match(pool, /^1 app\/main.py:\d+ middleware GZipMiddleware/m, pool);
  assert.match(pool, /^handler app\/routers\/pools.py:\d+ get_pool$/m, pool);
  assert.doesNotMatch(pool, /fallback candidate|handler unresolved/, pool);
  // A mount at a literal prefix receives the request.
  const mounted = fastapi.query('GET /auth/login');
  assert.match(mounted, /^handler app\/main.py:\d+ mount LegacyASGI\(\)$/m, mounted);
  assert.doesNotMatch(mounted, /fallback candidate|handler unresolved/, mounted);
  // A root-level catch-all remains a fallback candidate.
  const root = fastapi.query('GET /elsewhere');
  assert.match(root, /^# fallback candidate: app\/main.py:\d+ spa /m, root);
  assert.match(root, /^# partial: handler unresolved: .* \(app\/routing.py:\d+\)$/m, root);
});

test('Nest does not assume an environment variable unset when the run configuration sets it', t => {
  const { edit, query } = project(t, path.join(__dirname, 'fixtures/nest-catchall'));
  edit('main.ts', () => `import { Controller, Get, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

class DevLogger { use(req: any, res: any, next: () => void) { next(); } }

@Controller('items')
class ItemsController {
  @Get()
  list() { return []; }
}

@Module({})
class DevModule implements NestModule {
  configure(consumer: MiddlewareConsumer) { consumer.apply(DevLogger).forRoutes(ItemsController); }
}

@Module({
  imports: [...(process.env.NODE_ENV === 'development' ? [DevModule] : [])],
  controllers: [ItemsController],
})
class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  await app.listen(3000);
}
bootstrap();
`);
  // Without run configuration NODE_ENV is taken as unset: DevModule is dropped, partial.
  const plain = query('GET /items');
  assert.doesNotMatch(plain, /DevLogger/, plain);
  assert.match(plain, /^# partial: module imports assume process.env.NODE_ENV unset \(main.ts:\d+\)$/m, plain);
  // The documented run sets NODE_ENV: include DevModule under a partial assumption.
  edit('package.json', content => content.replace('{"name"', '{"scripts":{"start":"cross-env NODE_ENV=development nest start"},"name"'));
  const scripted = query('GET /items');
  assert.doesNotMatch(scripted, /assume process.env.NODE_ENV unset|^# complete:/m, scripted);
  assert.match(scripted, /middleware DevLogger/, scripted);
  assert.match(scripted, /^# assumes NODE_ENV=development \(package.json start script; env may override\)$/m, scripted);
  assert.match(scripted, /^# partial: module imports assume run environment/m, scripted);
});

test('Nest discovers shared global guards at the position of an environment-dependent spread', t => {
  const { cwd, edit, query } = project(t, path.join(__dirname, 'fixtures/nest-catchall'));
  for (const file of ['package.json', 'package-lock.json']) edit(file, content => content.replace(/7\.6\.18/g, '11.1.29'));
  edit('main.ts', () => `import { Controller, Get, Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';

class AuthGuard { canActivate() { return true; } }
class PermissionsGuard { canActivate() { return true; } }
class DevGuard { canActivate() { return true; } }
class ProductionGuard { canActivate() { return true; } }
@Module({ providers: [{ provide: APP_GUARD, useClass: AuthGuard }] })
class AuthModule {}
@Module({ providers: [{ provide: APP_GUARD, useClass: PermissionsGuard }] })
class PermissionsModule {}
@Module({ imports: [AuthModule], providers: [{ provide: APP_GUARD, useClass: DevGuard }] })
class DevToolsModule {}
@Module({ imports: [AuthModule], providers: [{ provide: APP_GUARD, useClass: ProductionGuard }] })
class ProductionModule {}

@Controller('items')
class ItemsController {
  @Get()
  list() { return []; }
}

@Module({
  imports: [...(process.env.NODE_ENV !== 'production' ? [DevToolsModule] : [ProductionModule]), PermissionsModule, AuthModule],
  controllers: [ItemsController],
})
class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  await app.listen(3000);
}
bootstrap();
`);
  const scripts = scripts => edit('package.json', text => JSON.stringify({ ...JSON.parse(text), scripts }));
  const unordered = output => [...output.matchAll(/^\d+ .* guard (\w+).* \[unordered\]$/gm)].map(match => match[1]);
  const orderIssue = /^# partial: order depends on undetermined process\.env\.NODE_ENV \(main\.ts:\d+\)$/m;
  const guards = output => [...output.matchAll(/^\d+ .* guard (\w+)/gm)].map(match => match[1]);
  scripts({ start: 'NODE_ENV=development nest start', 'start:prod': 'NODE_ENV=production nest start' });
  const scripted = query('GET /items');
  assert.deepEqual(guards(scripted), ['DevGuard', 'AuthGuard', 'PermissionsGuard'], scripted);
  assert.match(scripted, /^# assumes NODE_ENV=development \(package.json start script; env may override\)$/m, scripted);
  assert.match(scripted, /^# partial:/m, scripted);
  assert.doesNotMatch(scripted, /^# complete:/m, scripted);

  scripts({ start: 'nest start' });
  fs.writeFileSync(path.join(cwd, '.env'), 'NODE_ENV=development\n');
  const dotenv = query('GET /items');
  assert.deepEqual(guards(dotenv), ['DevGuard', 'AuthGuard', 'PermissionsGuard'], dotenv);
  assert.match(dotenv, /^# assumes NODE_ENV=development \(\.env; env may override\)$/m, dotenv);

  fs.renameSync(path.join(cwd, '.env'), path.join(cwd, '.env.development'));
  fs.writeFileSync(path.join(cwd, 'Dockerfile'), 'ENV NODE_ENV=production\n');
  const conflicting = query('GET /items');
  assert.deepEqual(guards(conflicting).sort(), ['AuthGuard', 'DevGuard', 'PermissionsGuard', 'ProductionGuard'], conflicting);
  assert.deepEqual(unordered(conflicting).sort(), ['AuthGuard', 'PermissionsGuard', 'ProductionGuard'], conflicting);
  assert.match(conflicting, orderIssue, conflicting);
  assert.match(conflicting, /^# partial: module imports unresolved/m, conflicting);
  assert.doesNotMatch(conflicting, /^# (?:assumes|complete):?/m, conflicting);

  edit('main.ts', content => content.replace("!== 'production'", "=== 'development'").replace(': [ProductionModule]', ': []')
    .replace(/Permissions/g, 'Tenant').replace(', providers: [{ provide: APP_GUARD, useClass: DevGuard }]', '')
    .replace('class TenantGuard', 'class Audit { use(req, res, next) { next(); } }\nclass TenantGuard')
    .replace('class TenantModule {}', "class TenantModule { configure(consumer) { consumer.apply(Audit).forRoutes(ItemsController); } }"));
  const repro = query('GET /items');
  assert.deepEqual(unordered(repro).sort(), ['AuthGuard', 'TenantGuard'], repro);
  assert.match(repro, /^\d+ .* middleware Audit .* \[unordered\]$/m, repro);
  assert.match(repro, orderIssue, repro);
  assert.doesNotMatch(repro, /^# complete:/m, repro);

  edit('main.ts', content => content.replace('@Module({ imports: [AuthModule] })',
    '@Module({ providers: [{ provide: APP_GUARD, useClass: DevGuard }] })'));
  const disjoint = query('GET /items');
  assert.deepEqual(guards(disjoint), ['DevGuard', 'TenantGuard', 'AuthGuard'], disjoint);
  assert.doesNotMatch(disjoint, /\[unordered\]|order depends on undetermined|^# complete:/m, disjoint);
});

test('Nest 11 runs middleware of @Global() modules first, whether the module is folded from a spread or imported', t => {
  // Measured on 11.1.29 and 12.6.3 (global-first since 11.0.5): RequestId (global RequestContextModule) runs before Audit (AppModule); 10.4.22
  // and a non-global RequestContextModule run Audit first.
  const { edit, query } = project(t, path.join(__dirname, 'fixtures/nest-catchall'));
  const version = v => content => content.replace(/7\.6\.18/g, v);
  for (const file of ['package.json', 'package-lock.json']) edit(file, version('11.1.29'));
  edit('main.ts', () => `import { Controller, Get, Global, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

class RequestId { use(req: any, res: any, next: () => void) { next(); } }
class Audit { use(req: any, res: any, next: () => void) { next(); } }

@Controller('items')
class ItemsController {
  @Get()
  list() { return []; }
}

@Global()
@Module({})
class RequestContextModule implements NestModule {
  configure(consumer: MiddlewareConsumer) { consumer.apply(RequestId).forRoutes(ItemsController); }
}

@Module({
  imports: [...(process.env.DISABLE_REQUEST_CONTEXT === 'true' ? [] : [RequestContextModule])],
  controllers: [ItemsController],
})
class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) { consumer.apply(Audit).forRoutes(ItemsController); }
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  await app.listen(3000);
}
bootstrap();
`);
  const layers = output => [...output.matchAll(/^\d+ \S+ middleware (\w+) /gm)].map(match => match[1]);
  const folded = query('GET /items');
  assert.deepEqual(layers(folded), ['RequestId', 'Audit'], folded);
  assert.doesNotMatch(folded, /order across modules uncertain/, folded);
  assert.match(folded, /^# partial: module imports assume process.env.DISABLE_REQUEST_CONTEXT unset \(main.ts:\d+\)$/m, folded);
  edit('main.ts', content => content.replace(/imports: \[\.\.\..*\],/, 'imports: [RequestContextModule],'));
  const direct = query('GET /items');
  assert.deepEqual(layers(direct), ['RequestId', 'Audit'], direct);
  assert.match(direct, /^# complete:/m, direct);
  // Global-first shipped in 11.0.5: 11.0.4 keeps the distance order, left partial.
  for (const file of ['package.json', 'package-lock.json']) edit(file, content => content.replace(/11\.1\.29/g, '11.0.4'));
  const early = query('GET /items');
  assert.deepEqual(layers(early), ['Audit', 'RequestId'], early);
  assert.match(early, /^# partial: middleware order across modules uncertain/m, early);
  // A range read by its lower bound: ~11.1 is 11.1.0, after 11.0.5.
  edit('package.json', content => content.replace(/"@nestjs\/core":\s*"[^"]*"/, '"@nestjs/core":"~11.1"'));
  edit('package-lock.json', () => '{"lockfileVersion":3,"packages":{}}');
  const ranged = query('GET /items');
  assert.deepEqual(layers(ranged), ['RequestId', 'Audit'], ranged);
  for (const file of ['package.json', 'package-lock.json']) edit(file, () => fs.readFileSync(path.join(__dirname, 'fixtures/nest-catchall', file), 'utf8').replace(/7\.6\.18/g, '11.0.4'));
  // Before Nest 11 every module orders by import distance: AppModule first, still left partial.
  for (const file of ['package.json', 'package-lock.json']) edit(file, content => content.replace(/11\.0\.4/g, '10.4.22'));
  const nest10 = query('GET /items');
  assert.deepEqual(layers(nest10), ['Audit', 'RequestId'], nest10);
  assert.match(nest10, /^# partial: middleware order across modules uncertain/m, nest10);
  // An unknown version claims no order across modules.
  for (const file of ['package.json', 'package-lock.json']) edit(file, content => content.replace(/"version":"10\.4\.22"/g, '"version":"x"').replace(/\^10\.4\.22/g, '*'));
  const unknown = query('GET /items');
  assert.match(unknown, /^# partial: middleware order across modules uncertain/m, unknown);
  assert.doesNotMatch(unknown, /^# complete/m, unknown);
});

test('Nest does not fold an env-conditional spread of a list mutated anywhere', t => {
  const { edit, query } = project(t, path.join(__dirname, 'fixtures/nest-catchall'));
  edit('main.ts', content => content.replace('const metadata = {', 'const items = [ItemsController];\n\nconst metadata = {')
    .replace('[...(process.env.DISABLE_ITEMS === \'true\' ? [] : [ItemsController])]', '[...(process.env.DISABLE_ITEMS === \'true\' ? [] : items)]'));
  assert.match(query('GET /v2/items'), /^handler main.ts:\d+ ItemsController.list$/m);
  for (const mutation of ['items.reverse();', 'items.push(NotFoundController);', 'items[0] = NotFoundController;', 'items.length = 0;',
    'register(items);', 'metadata.controllers.reverse();']) {
    edit('main.ts', content => content.replace(/\n\/\/ mutation\n.*\n/, '\n').replace('@Module(metadata)', `// mutation\n${mutation}\n@Module(metadata)`));
    const output = query('GET /v2/items');
    assert.match(output, /^# partial: controllers unresolved \(main.ts:\d+\)$/m, `${mutation}\n${output}`);
    assert.doesNotMatch(output, /^# complete|^handler main.ts:\d+ ItemsController.list$/m, `${mutation}\n${output}`);
  }
  // A let list reassigned anywhere is not folded either.
  edit('main.ts', content => content.replace(/\n\/\/ mutation\n.*\n/, '\n').replace('const items =', 'let items =')
    .replace('@Module(metadata)', 'items = [];\n@Module(metadata)'));
  assert.match(query('GET /v2/items'), /^# partial: controllers unresolved \(main.ts:\d+\)$/m);
  // A reversed APP_GUARD list: no guard is claimed in initializer order.
  edit('main.ts', content => content.replace('items = [];\n', '').replace('let items =', 'const items =')
    .replace("import { NestFactory } from '@nestjs/core';", "import { APP_GUARD, NestFactory } from '@nestjs/core';\n\n" +
      'class First { canActivate() { return true; } }\nclass Second { canActivate() { return true; } }\n' +
      'const guards = [{ provide: APP_GUARD, useClass: First }, { provide: APP_GUARD, useClass: Second }];')
    .replace('const metadata = {', "const metadata = {\n  providers: [...(process.env.NO_GUARDS ? [] : guards)],"));
  assert.match(query('GET /v2/items'), /^\d+ \S+ guard First [\s\S]*^\d+ \S+ guard Second /m);
  edit('main.ts', content => content.replace('@Module(metadata)', 'guards.reverse();\n@Module(metadata)'));
  const reversed = query('GET /v2/items');
  assert.match(reversed, /^# partial: providers unresolved \(main.ts:\d+\)$/m, reversed);
  assert.doesNotMatch(reversed, /^# complete|guard First|guard Second/m, reversed);
});

test('Routes matched through an unresolved prefix are ranked per server instance and never made complete', t => {
  // Two engines on two listeners: engine B's parameter-only route never displaces engine A's literal match.
  const gin = goProject(t, 'package main\n\nimport (\n\t"net/http"\n\t"os"\n\n\t"github.com/gin-gonic/gin"\n)\n\n' +
    'func items(c *gin.Context) {}\nfunc show(c *gin.Context) {}\nfunc user(c *gin.Context) {}\nfunc fresh(c *gin.Context) {}\n\n' +
    'func main() {\n\ta := gin.New()\n\tpa := a.Group(os.Getenv("PANEL_PREFIX"))\n\tpa.GET("/panel/items", items)\n\tpa.GET("/panel/:id", show)\n' +
    '\ta.GET("/users/:id", user)\n\ta.GET("/users/new", fresh)\n' +
    '\tb := gin.Default()\n\tb.Group(os.Getenv("PUBLIC_PREFIX")).GET("/:id", show)\n\tb.GET("/panel/:id", show)\n' +
    '\tgo a.Run(":8080")\n\tsrv := &http.Server{Addr: ":9090", Handler: b}\n\tsrv.ListenAndServe()\n}\n');
  const panel = gin('GET /x/panel/items');
  assert.match(panel, /^handler main.go:\d+ items$/m, panel);
  assert.match(panel, /^# partial: chosen over 2 routes matched through an unresolved path/m, panel);
  assert.doesNotMatch(panel, /^# complete/m, panel);
  const fresh = gin('GET /users/new');
  assert.match(fresh, /^handler main.go:\d+ fresh$/m, fresh);
  // Both engines match with a literal segment: each answers on its own.
  const other = gin('GET /panel/7');
  assert.match(other, /^# ambiguous wrappers /m, other);
  assert.match(other, /^route main.go:\d+ GET \/<\?>\/panel\/:id \(app main.go:\d+\)$/m, other);
  assert.match(other, /^route main.go:\d+ GET \/panel\/:id \(app main.go:\d+\)$/m, other);

  // Nest: one unresolved global prefix is one value for every route.
  const { edit, query } = project(t, path.join(__dirname, 'fixtures/nest-catchall'));
  edit('main.ts', () => "import { Controller, Get, Module } from '@nestjs/common';\nimport { NestFactory } from '@nestjs/core';\n\n" +
    "@Controller()\nclass AppController {\n  @Get('/')\n  root() { return 'ok'; }\n}\n\n" +
    "@Controller()\nclass SessionController {\n  @Get('session/:id')\n  one() { return {}; }\n  @Get('session/latest')\n  latest() { return {}; }\n  @Get('session')\n  session() { return {}; }\n}\n\n" +
    '@Module({ controllers: [AppController, SessionController] })\nclass AppModule {}\n\n' +
    'async function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  app.setGlobalPrefix(process.env.API_PREFIX);\n  await app.listen(3000);\n}\nbootstrap();\n');
  const session = query('GET /api/session');
  assert.match(session, /^handler main.ts:\d+ SessionController.session$/m, session);
  assert.match(session, /^# partial: /m, session);
  assert.doesNotMatch(session, /^# complete/m, session);
  // Under one prefix value Express keeps registration order: session/:id is registered before session/latest.
  assert.match(query('GET /api/session/latest'), /^handler main.ts:\d+ SessionController.one$/m);
});

test('FastAPI orders analysis entry-first across run configs, pre-filter, large modules, non-runtime trees and tight budgets', t => {
  const mkProject = (name, files) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `neorion-fastapi-${name}-`));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, 'repo');
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(cwd, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
    const run = (args, extraEnv = {}) => execFileSync(process.execPath, [cli, ...args], {
      cwd, env: { ...env, ...extraEnv }, encoding: 'utf8'
    });
    return { cwd, run };
  };
  const baseFillers = Object.fromEntries(Array.from({ length: 12 }, (_, i) =>
    [`aaa_filler_${String(i).padStart(2, '0')}.py`, `VALUE_${i} = ${i}\n`.repeat(10)]));

  // 1. Entry + reachable imports fit in tight budget while earlier-sorting fillers are skipped.
  const entryFiles = {
    'pyproject.toml': '[project]\nname = "entry-first"\nversion = "0.1.0"\ndependencies = ["fastapi==0.79.1"]\n',
    ...baseFillers,
    'z_app/__init__.py': '',
    'z_app/sub_deps.py': 'def get_db():\n    return "db"\n',
    'z_app/deps.py': 'from fastapi import Depends\nfrom z_app.sub_deps import get_db\n\ndef require_user(db=Depends(get_db)):\n    return db\n',
    'z_app/routers/__init__.py': '',
    'z_app/routers/items.py': 'from fastapi import APIRouter, Depends\nfrom z_app.deps import require_user\n\n' +
      'router = APIRouter()\n\n@router.get("/items", dependencies=[Depends(require_user)])\ndef list_items():\n    return []\n',
    'z_app/main.py': 'from fastapi import FastAPI\nfrom fastapi.middleware.gzip import GZipMiddleware\n' +
      'from z_app.routers import items\n\napp = FastAPI()\napp.add_middleware(GZipMiddleware)\napp.include_router(items.router, prefix="/api")\n'
  };
  // Without run config (text pre-filter FastAPI(): 6 reachable files).
  const prefiltered = mkProject('prefilter', entryFiles);
  let out = prefiltered.run(['query', 'wrappers', 'GET /api/items'], { NEORION_PYTHON_FILE_BUDGET: '6' });
  assert.match(out, /^# route: z_app\/routers\/items\.py:\d+ GET \/api\/items$/m);
  assert.match(out, /^1 z_app\/main\.py:\d+ middleware GZipMiddleware /m);
  assert.match(out, /^2 z_app\/deps\.py:\d+ dependency get_db /m);
  assert.match(out, /^3 z_app\/routers\/items\.py:\d+ dependency require_user /m);
  assert.match(out, /^handler z_app\/routers\/items\.py:\d+ list_items$/m);

  // Run-config entry discovery (Dockerfile CMD/ENTRYPOINT, compose command, Procfile, Makefile, pyproject [project.scripts]/[tool.poetry.scripts]).
  for (const [label, extra, cliFile] of [
    ['dockerfile-cmd', { 'Dockerfile': 'FROM python:3.11\nCMD ["uvicorn", "z_app.cli:app"]\n' }, true],
    ['dockerfile-entry', { 'Dockerfile': 'FROM python:3.11\nENTRYPOINT ["uvicorn", "z_app.cli:app"]\n' }, true],
    ['compose-inline', { 'compose.yaml': 'services:\n  api:\n    command: uvicorn z_app.cli:app --port 8000\n' }, true],
    ['compose-list', { 'compose.yaml': 'services:\n  api:\n    command:\n      - uvicorn\n      - z_app.cli:app\n' }, true],
    ['procfile', { 'Procfile': 'web: gunicorn -k uvicorn.workers.UvicornWorker z_app.cli:app\n' }, true],
    ['makefile', { 'Makefile': 'serve:\n\tuvicorn z_app.cli:app --port 8000\n' }, true],
    ['project-scripts', { 'pyproject.toml': entryFiles['pyproject.toml'] + '\n[project.scripts]\napi = "z_app.cli:serve"\n' }, false],
    ['poetry-scripts', { 'pyproject.toml': entryFiles['pyproject.toml'] + '\n[tool.poetry.scripts]\napi = "z_app.cli:serve"\n' }, false],
  ]) {
    const cliSrc = cliFile
      ? 'from z_app.main import app\n'
      : 'import uvicorn\n\ndef serve():\n    uvicorn.run("z_app.main:app")\n';
    const proj = mkProject(label, { ...entryFiles, 'z_app/cli.py': cliSrc, ...extra });
    const res = proj.run(['query', 'wrappers', 'GET /api/items'], { NEORION_PYTHON_FILE_BUDGET: '7' });
    assert.match(res, /^1 z_app\/main\.py:\d+ middleware GZipMiddleware /m, label);
    assert.match(res, /^2 z_app\/deps\.py:\d+ dependency get_db /m, label);
    assert.match(res, /^3 z_app\/routers\/items\.py:\d+ dependency require_user /m, label);
    assert.match(res, /^handler z_app\/routers\/items\.py:\d+ list_items$/m, label);
  }

  // Fallback APIRouter( text pre-filter when no FastAPI( or run config exists.
  const routerOnlyProj = mkProject('router-only', {
    'pyproject.toml': entryFiles['pyproject.toml'],
    ...baseFillers,
    'z_app/deps.py': 'def auth(): return 1\n',
    'z_app/router.py': 'from fastapi import APIRouter, Depends\nfrom z_app.deps import auth\nrouter = APIRouter()\n@router.get("/r", dependencies=[Depends(auth)])\ndef r(): return {}\n'
  });
  assert.match(routerOnlyProj.run(['query', 'search', '/r'], { NEORION_PYTHON_FILE_BUDGET: '2' }), /Python source analysis limit reached \(aaa_filler_00\.py:1\)/);

  // 2. Large generated single entry module (thousands of lines) is still analysed when budget is spent on it rather than fillers.
  const largeHelpers = Array.from({ length: 4500 }, (_, i) => `def generated_fn_${i}(x: int = ${i}):\n    return x`).join('\n');
  const largeEntry = 'from fastapi import FastAPI\nfrom fastapi.middleware.gzip import GZipMiddleware\n\n' +
    `${largeHelpers}\n\napp = FastAPI()\napp.add_middleware(GZipMiddleware)\n\n@app.get("/large")\ndef large_route():\n    return {}\n`;
  const bigFillers = Object.fromEntries(Array.from({ length: 10 }, (_, i) =>
    [`aaa_big_${i}.py`, `DATA_${i} = "${'x'.repeat(200)}"\n`.repeat(150)]));
  const largeProj = mkProject('large', {
    'pyproject.toml': entryFiles['pyproject.toml'],
    ...bigFillers,
    'z_app/main.py': largeEntry
  });
  out = largeProj.run(['query', 'wrappers', 'GET /large'], {
    NEORION_PYTHON_FILE_BUDGET: '2',
    NEORION_PYTHON_BYTE_BUDGET: String(Buffer.byteLength(largeEntry) + 10_000)
  });
  assert.match(out, /^1 z_app\/main\.py:\d+ middleware GZipMiddleware /m);
  assert.match(out, /^handler z_app\/main\.py:\d+ large_route$/m);

  // 3. Non-runtime trees (tests/, docs/, examples/, scripts/, migrations/) with FastAPI apps sorting first go last and are skipped first.
  const testApp = 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/live")\ndef test_live(): return {}\n@app.get("/test-only")\ndef test_only(): return {}\n';
  const nonRuntimeProj = mkProject('nonruntime', {
    'pyproject.toml': entryFiles['pyproject.toml'],
    'docs/app.py': testApp,
    'examples/app.py': testApp,
    'migrations/env.py': testApp,
    'scripts/app.py': testApp,
    'tests/test_app.py': testApp,
    'z_app/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/live")\ndef prod_live():\n    return {}\n'
  });
  out = nonRuntimeProj.run(['query', 'wrappers', 'GET /live'], { NEORION_PYTHON_FILE_BUDGET: '1' });
  assert.match(out, /^handler z_app\/main\.py:\d+ prod_live$/m);
  assert.doesNotMatch(out, /test_live|ambiguous/);
  assert.match(nonRuntimeProj.run(['query', 'wrappers', 'GET /test-only'], { NEORION_PYTHON_FILE_BUDGET: '1' }), /0 results/);

  // 4. Budget too small for reachable set names the first reachable-but-unanalysed file and never says # complete.
  const smallBudgetProj = mkProject('too-small', {
    'pyproject.toml': entryFiles['pyproject.toml'],
    ...baseFillers,
    'z_app/a.py': 'from fastapi import APIRouter\nrouter = APIRouter()\n@router.get("/a")\ndef a_handler(): return {}\n',
    'z_app/b.py': 'from fastapi import APIRouter\nrouter = APIRouter()\n@router.get("/b")\ndef b_handler(): return {}\n',
    'z_app/main.py': 'from fastapi import FastAPI\nfrom z_app import a, b\napp = FastAPI()\napp.include_router(a.router)\napp.include_router(b.router)\n' +
      '@app.get("/health")\ndef health():\n    return {}\n'
  });
  for (const args of [
    ['query', 'wrappers', 'GET /health'],
    ['query', 'wrappers', 'GET /b'],
    ['query', 'search', 'health', '--kind', 'route'],
    ['query', 'impact', 'health']
  ]) {
    const res = smallBudgetProj.run(args, { NEORION_PYTHON_FILE_BUDGET: '2' });
    assert.doesNotMatch(res, /^# complete:/m, args.join(' '));
    assert.match(res, /^# partial: Python source analysis limit reached \(z_app\/b\.py:1\)/m, `${args.join(' ')}\n${res}`);
  }

  // 5. Conflicting entry candidates are all analysed first and preserve existing conflict partials.
  const conflictProj = mkProject('conflict', {
    'pyproject.toml': entryFiles['pyproject.toml'],
    'Dockerfile': 'FROM python:3.11\nCMD ["uvicorn", "z_one.main:app"]\n',
    'Procfile': 'web: uvicorn z_two.main:app\n',
    ...baseFillers,
    'z_one/__init__.py': '',
    'z_one/extra.py': 'X = 1\n',
    'z_one/main.py': 'from fastapi import FastAPI\nfrom z_one import extra\napp = FastAPI()\n@app.get("/ping")\ndef one_ping(): return {}\n',
    'z_two/__init__.py': '',
    'z_two/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/ping")\ndef two_ping(): return {}\n'
  });
  const conflict = conflictProj.run(['query', 'wrappers', 'GET /ping'], { NEORION_PYTHON_FILE_BUDGET: '3' });
  assert.match(conflict, /^# ambiguous wrappers GET \/ping/m);
  assert.match(conflict, /^route z_one\/main\.py:\d+ GET \/ping \(app z_one\/main\.py:\d+\)$/m);
  assert.match(conflict, /^route z_two\/main\.py:\d+ GET \/ping \(app z_two\/main\.py:\d+\)$/m);
  assert.match(conflict, /uvicorn target unresolved or conflicting/);

  // Without run config, multiple FastAPI( apps are all analysed first despite fillers and deep imports.
  const multiAppProj = mkProject('multi-app', {
    'pyproject.toml': entryFiles['pyproject.toml'],
    ...baseFillers,
    'z_one/a.py': 'X = 1\n',
    'z_one/b.py': 'Y = 2\n',
    'z_one/main.py': 'from fastapi import FastAPI\nfrom z_one import a, b\napp = FastAPI()\n@app.get("/ping")\ndef one_ping(): return {}\n',
    'z_two/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/ping")\ndef two_ping(): return {}\n'
  });
  const multi = multiAppProj.run(['query', 'wrappers', 'GET /ping'], { NEORION_PYTHON_FILE_BUDGET: '3' });
  assert.match(multi, /^# ambiguous wrappers GET \/ping/m);
  assert.match(multi, /^route z_one\/main\.py:\d+ GET \/ping \(app z_one\/main\.py:\d+\)$/m);
  assert.match(multi, /^route z_two\/main\.py:\d+ GET \/ping \(app z_two\/main\.py:\d+\)$/m);
});

test('FastAPI preserves split-router, circular-middleware and unanalysed-budget semantics under entry-first analysis', t => {
  const mkProject = (name, files) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `neorion-fastapi-${name}-`));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, 'repo');
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(cwd, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
    const run = (args, extraEnv = {}) => execFileSync(process.execPath, [cli, ...args], {
      cwd, env: { ...env, ...extraEnv }, encoding: 'utf8'
    });
    return { cwd, run };
  };

  const baseRepro = {
    'pyproject.toml': '[project]\nname = "demo"\nversion = "0.1.0"\ndependencies = ["fastapi==0.79.1"]\n',
    'app/__init__.py': '',
    'app/deps.py': 'def require_current_user():\n    return "user"\n',
    'app/api/__init__.py': 'from fastapi import APIRouter\n\nrouter = APIRouter(prefix="/api")\n\nimport app.api.health\nimport app.api.profile\n',
    'app/api/health.py': 'from app.api import router\n\n@router.get("/health")\ndef health():\n    return {"ok": True}\n',
    'app/api/profile.py': 'from fastapi import Depends\nfrom app.api import router\nfrom app.deps import require_current_user\n\n' +
      '@router.get("/users/me", dependencies=[Depends(require_current_user)])\ndef get_me():\n    return {"me": True}\n',
    'app/public.py': 'from fastapi import APIRouter\n\nusers_router = APIRouter(prefix="/api/users")\n\n' +
      '@users_router.get("/{user_id}")\ndef get_public_user(user_id: str):\n    return {"id": user_id}\n',
    'app/main.py': 'from fastapi import FastAPI\nfrom fastapi.middleware.cors import CORSMiddleware\n' +
      'from app.api import router\nfrom app.public import users_router\n\n' +
      'app = FastAPI()\napp.add_middleware(CORSMiddleware)\napp.include_router(router)\napp.include_router(users_router)\n'
  };

  // 1. Router split across colliding submodule imports + later parameterized route.
  const paramProj = mkProject('split-param', baseRepro);
  const paramOut = paramProj.run(['query', 'wrappers', 'GET /api/users/me']);
  assert.match(paramOut, /^# route: app\/api\/profile\.py:5 GET \/api\/users\/me$/m, paramOut);
  assert.match(paramOut, /^1 app\/main\.py:7 middleware CORSMiddleware /m, paramOut);
  assert.match(paramOut, /^2 app\/api\/profile\.py:5 dependency require_current_user /m, paramOut);
  assert.match(paramOut, /^handler app\/api\/profile\.py:6 get_me$/m, paramOut);
  assert.match(paramOut, /^# partial: registration order across modules unresolved \(app\/api\/profile\.py:5\)$/m, paramOut);
  assert.doesNotMatch(paramOut, /^# complete:/m, paramOut);

  // 2. Same split router + mount("/") StaticFiles.
  const mountFiles = {
    ...baseRepro,
    'app/main.py': 'from fastapi import FastAPI\nfrom fastapi.middleware.cors import CORSMiddleware\nfrom fastapi.staticfiles import StaticFiles\n' +
      'from app.api import router\n\napp = FastAPI()\napp.add_middleware(CORSMiddleware)\napp.include_router(router)\n' +
      'app.mount("/", StaticFiles(directory="static"), name="static")\n'
  };
  delete mountFiles['app/public.py'];
  const mountProj = mkProject('split-mount', mountFiles);
  const mountOut = mountProj.run(['query', 'wrappers', 'GET /api/users/me']);
  assert.match(mountOut, /^# route: app\/api\/profile\.py:5 GET \/api\/users\/me$/m, mountOut);
  assert.match(mountOut, /^1 app\/main\.py:7 middleware CORSMiddleware /m, mountOut);
  assert.match(mountOut, /^2 app\/api\/profile\.py:5 dependency require_current_user /m, mountOut);
  assert.match(mountOut, /^handler app\/api\/profile\.py:6 get_me$/m, mountOut);
  assert.match(mountOut, /^# partial: registration order across modules unresolved \(app\/api\/profile\.py:5\)$/m, mountOut);
  assert.doesNotMatch(mountOut, /^# complete:|mount StaticFiles/m, mountOut);

  // 3. Budget skips a submodule mutating the router: partial (never # complete) across both fallback forms.
  for (const [label, files, budget] of [
    ['budget-param', baseRepro, '5'],
    ['budget-mount', mountFiles, '4']
  ]) {
    const res = mkProject(label, files).run(['query', 'wrappers', 'GET /api/users/me'], { NEORION_PYTHON_FILE_BUDGET: budget });
    assert.doesNotMatch(res, /^# complete:/m, `${label}\n${res}`);
    assert.match(res, /^# partial: Python source analysis limit reached \(app\/api\/profile\.py:1\)$/m, `${label}\n${res}`);
  }

  // 4. Colliding `from ... import routes`, try/except, zero-arg helper side-effect imports, and single-submodule complete.
  for (const [label, initBody] of [
    ['from-alias', 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/api")\nfrom app.api.health import health as _r\nfrom app.api.profile import get_me as _r\n'],
    ['try-import', 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/api")\ntry:\n    import app.api.health\n    import app.api.profile\nexcept ImportError:\n    pass\n'],
    ['helper-import', 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/api")\ndef load():\n    import app.api.health\n    import app.api.profile\nload()\n']
  ]) {
    const res = mkProject(label, { ...mountFiles, 'app/api/__init__.py': initBody }).run(['query', 'wrappers', 'GET /api/users/me']);
    assert.match(res, /^handler app\/api\/profile\.py:6 get_me$/m, `${label}\n${res}`);
    assert.match(res, /^2 app\/api\/profile\.py:5 dependency require_current_user /m, `${label}\n${res}`);
    assert.doesNotMatch(res, /^# complete:|mount StaticFiles/m, `${label}\n${res}`);
  }
  const singleSub = mkProject('single-sub', {
    ...mountFiles,
    'app/api/__init__.py': 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/api")\nimport app.api.health\n'
  });
  fs.rmSync(path.join(singleSub.cwd, 'app/api/profile.py'), { force: true });
  const singleOut = singleSub.run(['query', 'wrappers', 'GET /api/health']);
  assert.match(singleOut, /^handler app\/api\/health\.py:4 health$/m, singleOut);
  assert.match(singleOut, /^# complete: indexed backend chains$/m, singleOut);

  // 5. Dynamically loaded submodule mutating router after main.py runs + same-file post-include mutation excluded.
  const dynamicProj = mkProject('dynamic-late', {
    ...mountFiles,
    'app/api/__init__.py': 'import importlib\nfrom fastapi import APIRouter\nrouter = APIRouter(prefix="/api")\nimportlib.import_module("app.api.profile")\n',
    'app/main.py': 'from fastapi import APIRouter, FastAPI\nfrom fastapi.middleware.cors import CORSMiddleware\nfrom fastapi.staticfiles import StaticFiles\n' +
      'from app.api import router\n\nlocal_r = APIRouter()\n@local_r.get("/before")\ndef before():\n    return {}\n\n' +
      'app = FastAPI()\napp.add_middleware(CORSMiddleware)\napp.include_router(router)\napp.include_router(local_r)\n' +
      '@local_r.get("/after")\ndef after():\n    return {}\napp.mount("/", StaticFiles(directory="static"), name="static")\n'
  });
  const dynMe = dynamicProj.run(['query', 'wrappers', 'GET /api/users/me']);
  assert.match(dynMe, /^handler app\/api\/profile\.py:6 get_me$/m, dynMe);
  assert.match(dynMe, /^# partial: registration order across modules unresolved /m, dynMe);
  assert.doesNotMatch(dynMe, /^# complete:|mount StaticFiles/m, dynMe);
  assert.match(dynamicProj.run(['query', 'wrappers', 'GET /before']), /^handler app\/main\.py:8 before$/m);
  assert.match(dynamicProj.run(['query', 'wrappers', 'GET /after']), /^handler app\/main\.py:18 mount StaticFiles$/m);

  // 6. Bottom-of-main circular middleware import keeps Python execution middleware order (outermost first).
  const mwProj = mkProject('bottom-mw', {
    'pyproject.toml': baseRepro['pyproject.toml'],
    'app/__init__.py': '',
    'app/auth_middleware.py': 'from app.main import app\n\n@app.middleware("http")\nasync def verify_token(request, call_next):\n    return await call_next(request)\n',
    'app/main.py': 'from fastapi import FastAPI\nfrom fastapi.middleware.cors import CORSMiddleware\n\n' +
      'app = FastAPI()\napp.add_middleware(CORSMiddleware)\n\n@app.get("/ping")\ndef ping():\n    return {}\n\nfrom app import auth_middleware\n'
  });
  const mwOut = mwProj.run(['query', 'wrappers', 'GET /ping']);
  assert.match(mwOut, /^1 app\/auth_middleware\.py:3 middleware verify_token .*\n2 app\/main\.py:5 middleware CORSMiddleware /m, mwOut);
  assert.match(mwOut, /^# partial: registration order across modules unresolved \(app\/auth_middleware\.py:3\)$/m, mwOut);
});

test('FastAPI evaluates env, RunEnv, helper and BaseSettings configuration guards at defaults', t => {
  const mkApp = (files, sub) => {
    const proj = wasmProject(t, 'fastapi-review/helpers-global');
    for (const f of fs.readdirSync(proj.cwd)) if (f !== 'pyproject.toml') fs.rmSync(path.join(proj.cwd, f), { recursive: true, force: true });
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(proj.cwd, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    return proj;
  };
  const preamble = 'import os\nfrom functools import lru_cache\nfrom fastapi import FastAPI\nfrom pydantic import BaseSettings, Field\n' +
    'from starlette.middleware.base import BaseHTTPMiddleware\n\nclass AuditMiddleware(BaseHTTPMiddleware):\n    pass\n\n' +
    'class RootPathMiddleware(BaseHTTPMiddleware):\n    pass\n\n';

  // 1. BaseSettings default False -> middleware absent with assumption note, not # complete.
  for (const fieldDecl of ['enable_audit: bool = False', 'enable_audit: bool = Field(default=False)']) {
    const p = mkApp({
      'main.py': preamble +
        `class Settings(BaseSettings):\n    ${fieldDecl}\n\n@lru_cache\ndef get_settings():\n    return Settings()\n\n` +
        'settings = Settings()\napp = FastAPI()\n\nif settings.enable_audit:\n    app.add_middleware(AuditMiddleware)\n\n' +
        '@app.get("/ping")\ndef ping():\n    return {}\n'
    });
    const out = p.query('GET /ping');
    assert.doesNotMatch(out, /AuditMiddleware/, out);
    assert.match(out, /^# assumes default settings\.enable_audit=False \(main\.py:\d+; env may override\)$/m, out);
    assert.match(out, /^# partial: settings default assumed /m, out);
    assert.doesNotMatch(out, /^# complete/m, out);
  }

  // 2. BaseSettings default True (direct and via get_settings()) -> present without [cond].
  for (const expr of ['settings.enable_audit', 'get_settings().enable_audit']) {
    const p = mkApp({
      'main.py': preamble +
        'class Settings(BaseSettings):\n    enable_audit: bool = Field(default=True)\n\n@lru_cache\ndef get_settings():\n    return Settings()\n\n' +
        `settings = Settings()\napp = FastAPI()\n\nif ${expr}:\n    app.add_middleware(AuditMiddleware)\n\n` +
        '@app.get("/ping")\ndef ping():\n    return {}\n'
    });
    const out = p.query('GET /ping');
    assert.match(out, /^1 main\.py:\d+ middleware AuditMiddleware \[app; add_middleware; def main\.py:\d+\]$/m, out);
    assert.doesNotMatch(out, /AuditMiddleware.*\[cond\]/, out);
    assert.match(out, /^# assumes default .*enable_audit=True /m, out);
  }

  // 3. Required BaseSettings field without default keeps [cond] and conditional registration partial.
  const requiredProj = mkApp({
    'main.py': preamble +
      'class Settings(BaseSettings):\n    enable_audit: bool = Field(...)\n\nsettings = Settings()\napp = FastAPI()\n\n' +
      'if settings.enable_audit:\n    app.add_middleware(AuditMiddleware)\n\n@app.get("/ping")\ndef ping():\n    return {}\n'
  });
  const reqOut = requiredProj.query('GET /ping');
  assert.match(reqOut, /^1 main\.py:\d+ middleware AuditMiddleware .*\[cond\]$/m, reqOut);
  assert.match(reqOut, /^# partial: conditional registration /m, reqOut);

  // 4. Helper with list comprehension + os.getenv + RunEnv (.env vs Dockerfile conflict vs package script).
  const helperCode = preamble +
    'def root_paths():\n    return [p for p in os.getenv("ROOT_PATHS", "").split(",") if p]\n\n' +
    'app = FastAPI()\n\nif root_paths():\n    app.add_middleware(RootPathMiddleware)\n\n' +
    'if os.getenv("FLAG", "false").lower() == "true":\n    app.add_middleware(AuditMiddleware)\n\n' +
    '@app.get("/ping")\ndef ping():\n    return {}\n';

  const unsetOut = mkApp({ 'main.py': helperCode }).query('GET /ping');
  assert.doesNotMatch(unsetOut, /RootPathMiddleware|AuditMiddleware/, unsetOut);
  assert.match(unsetOut, /^# assumes ROOT_PATHS unset -> default "" /m, unsetOut);
  assert.match(unsetOut, /^# assumes FLAG unset -> default "false" /m, unsetOut);
  assert.doesNotMatch(unsetOut, /^# complete/m, unsetOut);

  const dotenvOut = mkApp({ 'main.py': helperCode, '.env': 'ROOT_PATHS=x\nFLAG=TRUE\n' }).query('GET /ping');
  assert.match(dotenvOut, /^1 main\.py:\d+ middleware AuditMiddleware \[app; add_middleware; def main\.py:\d+\]$/m, dotenvOut);
  assert.match(dotenvOut, /^2 main\.py:\d+ middleware RootPathMiddleware \[app; add_middleware; def main\.py:\d+\]$/m, dotenvOut);
  assert.doesNotMatch(dotenvOut, /\[cond\]/, dotenvOut);
  assert.match(dotenvOut, /^# assumes ROOT_PATHS="x" \(/m, dotenvOut);

  const dockerOut = mkApp({ 'main.py': helperCode, 'Dockerfile': 'FROM python:3.11\nENV ROOT_PATHS=x\n' }).query('GET /ping');
  assert.match(dockerOut, /^1 main\.py:\d+ middleware RootPathMiddleware \[app; add_middleware; def main\.py:\d+\]$/m, dockerOut);
  assert.doesNotMatch(dockerOut, /AuditMiddleware|\[cond\]/, dockerOut);

  const scriptOut = mkApp({
    'main.py': helperCode,
    'package.json': JSON.stringify({ name: 'svc', scripts: { start: 'ROOT_PATHS=x uvicorn main:app' } })
  }).query('GET /ping');
  assert.match(scriptOut, /^1 main\.py:\d+ middleware RootPathMiddleware \[app; add_middleware; def main\.py:\d+\]$/m, scriptOut);
  assert.doesNotMatch(scriptOut, /\[cond\]/, scriptOut);

  const conflictOut = mkApp({
    'main.py': helperCode,
    '.env': 'ROOT_PATHS=x\n',
    'Dockerfile': 'FROM python:3.11\nENV ROOT_PATHS=y\n'
  }).query('GET /ping');
  assert.match(conflictOut, /^1 main\.py:\d+ middleware RootPathMiddleware .*\[cond\]$/m, conflictOut);
  assert.match(conflictOut, /^# partial: conditional registration /m, conflictOut);

  // 5. Module constant, dotted helper module, if/elif/else, @app.middleware("http"), and Starlette route shadows.
  const comboProj = mkApp({
    'config.py': 'import os\nUSE_AUDIT = os.environ.get("USE_AUDIT", "off").lower() == "on"\ndef is_beta():\n    return bool(os.getenv("ENABLE_BETA", ""))\n',
    'main.py': 'import os\nimport config\nfrom starlette.applications import Starlette\nfrom starlette.middleware.base import BaseHTTPMiddleware\n' +
      'from starlette.responses import JSONResponse\nfrom starlette.routing import Route\nfrom config import USE_AUDIT\n\n' +
      'class DebugMw(BaseHTTPMiddleware):\n    pass\n\nclass ProdMw(BaseHTTPMiddleware):\n    pass\n\n' +
      'def disabled_handler(req):\n    return JSONResponse({})\n\ndef fallback_handler(req):\n    return JSONResponse({})\n\n' +
      'app = Starlette(routes=[])\n\nif USE_AUDIT:\n    app.add_middleware(DebugMw)\nelif os.getenv("MODE", "prod") == "prod":\n' +
      '    app.add_middleware(ProdMw)\n\nif config.is_beta():\n    app.add_route("/items/{id}", disabled_handler)\n\n' +
      'app.add_route("/items/{id}", fallback_handler)\n'
  });
  const combo = comboProj.query('GET /items/42');
  assert.match(combo, /^1 main\.py:\d+ middleware ProdMw \[app; add_middleware; def main\.py:\d+\]$/m, combo);
  assert.doesNotMatch(combo, /DebugMw|disabled_handler|\[cond\]/, combo);
  assert.match(combo, /^handler main\.py:\d+ fallback_handler$/m, combo);
  assert.match(combo, /^# partial: route GET \/items\/:id \(main\.py:\d+\) behind config\.is_beta\(\) \(ENABLE_BETA unset -> ""\), off at the default config; env may override \(main\.py:\d+\)$/m, combo);
});

test('FastAPI config guards stay undetermined in a function that rebinds a parameter', t => {
  const query = (body, call = 'create_app()', route = 'GET /items') => {
    const proj = wasmProject(t, 'fastapi-review/helpers-global');
    for (const f of fs.readdirSync(proj.cwd)) if (f !== 'pyproject.toml') fs.rmSync(path.join(proj.cwd, f), { recursive: true, force: true });
    fs.writeFileSync(path.join(proj.cwd, 'main.py'), 'import os\nfrom fastapi import FastAPI\nfrom fastapi.middleware.cors import CORSMiddleware\n' +
      'from starlette.middleware.gzip import GZipMiddleware\nfrom starlette.middleware.httpsredirect import HTTPSRedirectMiddleware\n\n' +
      'DEFAULT_ORIGINS = ["https://app.example.com"]\n\n' + body +
      '    @app.get("/items")\n    def items():\n        return []\n    return app\n\n' + `app = ${call}\n`);
    return proj.query(route);
  };

  // A function that rebinds a parameter (None sentinel, `x = x or DEFAULT`, flag switched under an env check) keeps its
  // guards undetermined: registrations in the branch may read the rebound value, which is not replayed there.
  for (const [body, call, layer] of [
    ['def create_app(env: str | None = None) -> FastAPI:\n    if env is None:\n        env = os.getenv("APP_ENV", "production")\n' +
      '    app = FastAPI()\n    if env == "production":\n        app.add_middleware(HTTPSRedirectMiddleware)\n', 'create_app()', 'HTTPSRedirectMiddleware'],
    ['def create_app(env: str | None = None) -> FastAPI:\n    if env is None:\n        env = os.getenv("APP_ENV", "production")\n' +
      '    app = FastAPI()\n    if env == "production":\n        app.add_middleware(HTTPSRedirectMiddleware)\n', 'create_app("dev")', 'HTTPSRedirectMiddleware'],
    ['def create_app(debug: bool = False):\n    if os.environ.get("APP_DEBUG") == "1":\n        debug = True\n' +
      '    app = FastAPI()\n    if debug:\n        app.add_middleware(GZipMiddleware)\n', 'create_app()', 'GZipMiddleware'],
    ...['    cors_origins = cors_origins or DEFAULT_ORIGINS\n', '    if cors_origins is None:\n        cors_origins = DEFAULT_ORIGINS\n'].map(fill =>
      ['def create_app(cors_origins: list[str] | None = None) -> FastAPI:\n' + fill +
        '    app = FastAPI()\n    if cors_origins:\n        app.add_middleware(CORSMiddleware, allow_origins=cors_origins)\n', 'create_app()', 'CORSMiddleware'])
  ]) {
    const out = query(body, call);
    assert.match(out, new RegExp(`^1 main\\.py:\\d+ middleware ${layer}.* \\[cond\\]$`, 'm'), out);
    assert.match(out, /^# partial: conditional registration /m, out);
  }

  // Loop, with-as, augmented, walrus, except-as, nonlocal and in-place mutation rebinding stay undetermined.
  for (const rebind of [
    '    for gz in os.getenv("LAYERS", "").split(","):\n        pass\n',
    '    with open("flag") as gz:\n        pass\n',
    '    gz += 1\n',
    '    if (gz := len(os.getenv("X", ""))) > 5:\n        pass\n',
    '    try:\n        pass\n    except Exception as gz:\n        pass\n',
    '    def on():\n        nonlocal gz\n        gz = 1\n    on()\n',
    '    gz = gz or []\n    gz.append(1)\n'
  ]) {
    const out = query('def create_app(gz=0):\n' + rebind + '    app = FastAPI()\n    if gz:\n        app.add_middleware(GZipMiddleware)\n');
    assert.match(out, /^1 main\.py:\d+ middleware GZipMiddleware \[app; add_middleware\] \[cond\]$/m, `${rebind}\n${out}`);
    assert.match(out, /^# partial: conditional registration /m, out);
  }
  // A local rebound by with-as is not its earlier assignment either.
  const local = query('def create_app():\n    gz = False\n    with open("flag") as gz:\n        pass\n    app = FastAPI()\n    if gz:\n        app.add_middleware(GZipMiddleware)\n');
  assert.match(local, /GZipMiddleware .*\[cond\]$/m, local);
});

test('FastAPI statements in a branch not taken at the default config bind nothing, and record the guard', t => {
  const query = (files, route) => {
    const proj = wasmProject(t, 'fastapi-review/helpers-global');
    for (const f of fs.readdirSync(proj.cwd)) if (f !== 'pyproject.toml') fs.rmSync(path.join(proj.cwd, f), { recursive: true, force: true });
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(proj.cwd, file), text);
    return proj.query(route);
  };
  const head = 'import os\nfrom fastapi import Depends, FastAPI, APIRouter\nfrom pydantic import BaseSettings\n\n' +
    'def require_auth():\n    return True\n\ndef api_key():\n    return True\n\n';
  const tail = '\n@api.get("/items")\ndef list_items():\n    return []\n\napp = FastAPI()\napp.include_router(api)\n';
  const authed = /^1 main\.py:\d+ dependency require_auth \[router; via router dependencies; def main\.py:5\]$/m;

  // Rebinding under a parameter that is false at the call: the authenticated router stays bound.
  const testing = query({ 'main.py': head + 'def create_app(testing: bool = False) -> FastAPI:\n' +
    '    api = APIRouter(prefix="/api", dependencies=[Depends(require_auth)])\n    if testing:\n        api = APIRouter(prefix="/api")\n\n' +
    '    @api.get("/items")\n    def list_items():\n        return []\n\n    app = FastAPI()\n    app.include_router(api)\n    return app\n\napp = create_app()\n' }, 'GET /api/items');
  assert.match(testing, authed, testing);
  assert.match(testing, /^# assumes testing is false \(main\.py:\d+\)$/m, testing);

  // if/else on a settings flag: the else branch does not rebind when the flag defaults to True, and binds when False.
  const settings = value => head + `class Settings(BaseSettings):\n    ENABLE_AUTH: bool = ${value}\n\nsettings = Settings()\n` +
    'if settings.ENABLE_AUTH:\n    api = APIRouter(prefix="/api", dependencies=[Depends(require_auth)])\nelse:\n    api = APIRouter(prefix="/api")\n' + tail;
  const on = query({ 'main.py': settings('True') }, 'GET /api/items');
  assert.match(on, authed, on);
  assert.match(on, /^# partial: settings default assumed /m, on);
  const off = query({ 'main.py': settings('False') }, 'GET /api/items');
  assert.match(off, /: 0 layers/, off);
  assert.match(off, /^# partial: settings default assumed /m, off);
  assert.doesNotMatch(off, /^# complete/m, off);

  // The same on an env check, at the default and with the run configuration setting it.
  const env = head + 'if os.getenv("ENABLE_AUTH") == "1":\n    api = APIRouter(prefix="/api", dependencies=[Depends(require_auth)])\nelse:\n    api = APIRouter(prefix="/api")\n' + tail;
  const unset = query({ 'main.py': env }, 'GET /api/items');
  assert.match(unset, /: 0 layers/, unset);
  assert.match(unset, /^# partial: env default assumed /m, unset);
  const set = query({ 'main.py': env, '.env': 'ENABLE_AUTH=1\n' }, 'GET /api/items');
  assert.match(set, authed, set);
  assert.doesNotMatch(set, /^# complete/m, set);

  // elif chain: only the branch taken at the default rebinds.
  const elif = query({ 'main.py': head + 'MODE = os.getenv("AUTH_MODE", "jwt")\napi = APIRouter(prefix="/api")\n' +
    'if MODE == "key":\n    api = APIRouter(prefix="/api", dependencies=[Depends(api_key)])\nelif MODE == "jwt":\n' +
    '    api = APIRouter(prefix="/api", dependencies=[Depends(require_auth)])\nelse:\n    api = APIRouter(prefix="/other")\n' + tail }, 'GET /api/items');
  assert.match(elif, authed, elif);
  assert.doesNotMatch(elif, /api_key/, elif);
  assert.match(elif, /^# partial: env default assumed /m, elif);

  // An undetermined guard keeps the binding outside it, as before.
  const runtime = query({ 'main.py': head + 'api = APIRouter(prefix="/api", dependencies=[Depends(require_auth)])\n' +
    'if os.path.exists("/tmp/testing"):\n    api = APIRouter(prefix="/api")\n' + tail }, 'GET /api/items');
  assert.match(runtime, authed, runtime);

  // uvicorn.run behind a guard: the run that is not taken selects nothing; the selection holds under its assumption.
  const apps = 'import os\nimport uvicorn\nfrom fastapi import FastAPI\n\napp = FastAPI()\nadmin = FastAPI()\n\n' +
    '@app.get("/items")\ndef items():\n    return []\n\n@admin.get("/items")\ndef admin_items():\n    return []\n\n';
  for (const launch of ['if os.getenv("ROLE", "public") == "admin":\n    uvicorn.run(admin)\nelse:\n    uvicorn.run(app)\n',
    'if os.getenv("ROLE", "public") == "public":\n    uvicorn.run(app)\n']) {
    const out = query({ 'main.py': apps + launch }, 'GET /items');
    assert.match(out, /^# route: main\.py:8 GET \/items$/m, out);
    assert.match(out, /^# assumes ROLE unset -> default "public" /m, out);
    assert.match(out, /^# partial: env default assumed /m, out);
  }
  const untaken = query({ 'main.py': apps + 'if os.getenv("ROLE", "public") == "admin":\n    uvicorn.run(admin)\n' }, 'GET /items');
  assert.match(untaken, /^# ambiguous wrappers GET \/items : 2 results/m, untaken);
  assert.doesNotMatch(untaken, /^# complete/m, untaken);

  // Every branch decided without assumptions and the taken one returns: what follows does not run.
  const returned = query({ 'main.py': 'from fastapi import FastAPI\nfrom starlette.middleware.base import BaseHTTPMiddleware\n\n' +
    'class AuthMiddleware(BaseHTTPMiddleware):\n    pass\n\ndef setup_auth(app: FastAPI, mode: str = "none") -> None:\n' +
    '    if mode == "jwt":\n        scheme = "Bearer"\n    elif mode == "api_key":\n        scheme = "ApiKey"\n    else:\n        return\n' +
    '    app.add_middleware(AuthMiddleware)\n\napp = FastAPI()\nsetup_auth(app)\n\n@app.get("/items")\ndef list_items():\n    return []\n' }, 'GET /items');
  assert.doesNotMatch(returned, /AuthMiddleware/, returned);

  // An include that is off at the default, of a router filled by unresolved code, keeps its guard as a partial.
  const plugins = query({ 'main.py': 'from fastapi import FastAPI, APIRouter\nfrom pydantic import BaseSettings\nfrom external_plugins import register\n\n' +
    'class Settings(BaseSettings):\n    enable_plugins: bool = False\n\nsettings = Settings()\nplugin_router = APIRouter()\nregister(plugin_router)\n\n' +
    'app = FastAPI()\nif settings.enable_plugins:\n    app.include_router(plugin_router)\n\n@app.get("/items")\ndef list_items():\n    return []\n' }, 'GET /items');
  assert.match(plugins, /^# partial: settings default assumed /m, plugins);
  assert.doesNotMatch(plugins, /^# complete/m, plugins);
});

test('FastAPI stays partial for apps bound in a decided branch and for guards in functions that rebind a parameter', t => {
  const query = (files, route) => {
    const proj = wasmProject(t, 'fastapi-review/helpers-global');
    for (const f of fs.readdirSync(proj.cwd)) if (f !== 'pyproject.toml') fs.rmSync(path.join(proj.cwd, f), { recursive: true, force: true });
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(proj.cwd, file), text);
    return proj.query(route);
  };

  // App built differently per branch of a constant guard, then handed to a middleware helper: never complete.
  const branchApp = 'from fastapi import FastAPI\nfrom starlette.middleware.base import BaseHTTPMiddleware\n\n' +
    'class TimingMiddleware(BaseHTTPMiddleware):\n    async def dispatch(self, request, call_next):\n        return await call_next(request)\n\n' +
    'ENVIRONMENT = "development"\n\ndef setup_middleware(app: FastAPI) -> None:\n    app.add_middleware(TimingMiddleware)\n\n' +
    'if ENVIRONMENT == "production":\n    app = FastAPI(docs_url=None, redoc_url=None)\nelse:\n    app = FastAPI()\n' +
    'setup_middleware(app)\n\n@app.get("/ping")\ndef ping():\n    return 1\n';
  const ping = query({ 'main.py': branchApp }, 'GET /ping');
  assert.match(ping, /^# partial: /m, ping);
  assert.doesNotMatch(ping, /^# complete/m, ping);

  // A None-sentinel parameter filled in the body and read under a feature flag: the guard stays undetermined.
  const crud = 'from typing import Optional\nfrom fastapi import APIRouter, Depends, FastAPI\n\n' +
    'def require_admin():\n    return {"role": "admin"}\n\ndef get_db():\n    yield "db"\n\n' +
    'def build_crud_router(prefix: str, read_only: bool = False, write_dependencies: Optional[list] = None) -> APIRouter:\n' +
    '    router = APIRouter(prefix=prefix)\n    if write_dependencies is None:\n        write_dependencies = [Depends(require_admin)]\n\n' +
    '    @router.get("/")\n    def list_items(db=Depends(get_db)):\n        return []\n\n' +
    '    if not read_only:\n        @router.post("/", dependencies=write_dependencies)\n        def create_item(db=Depends(get_db)):\n            return {}\n\n' +
    '    return router\n\napp = FastAPI()\napp.include_router(build_crud_router("/items"))\n';
  const post = query({ 'main.py': crud }, 'POST /items/');
  assert.match(post, /^handler main\.py:\d+ create_item \[cond\]$/m, post);
  assert.match(post, /^# partial: conditional registration /m, post);
  const prefix = query({ 'main.py': 'from fastapi import APIRouter, FastAPI\n\nrouter = APIRouter()\n\n@router.get("/items")\ndef items():\n    return []\n\n' +
    'def create_app(api_prefix: str = "") -> FastAPI:\n    app = FastAPI()\n    api_prefix = api_prefix or "/api/v1"\n' +
    '    if api_prefix == "/api/v1":\n        app.include_router(router, prefix=api_prefix)\n    return app\n\napp = create_app()\n' }, 'GET /api/v1/items');
  assert.doesNotMatch(prefix, /^# complete/m, prefix);
});

const outerServer = path.join(__dirname, 'fixtures/nest-outer-server');
const outerRows = output => output.match(/^\d+ .*\[app; outer server;.*$/gm) ?? [];

test('Nest links the outer Express server of the production bundler entry ahead of the Nest layers', t => {
  const { query } = project(t, outerServer);
  const health = query('GET /api/v1/health');
  golden('nest-outer-server', health);
  const rows = health.match(/^\d+ .*$/gm);
  assert.deepEqual(rows.slice(0, 5).map(row => row.replace(/ \[.*$/, '')), [
    '1 src/run/prod.ts:12 middleware stripPrefixMiddleware()',
    '2 src/run/prod.ts:13 middleware cors()',
    '3 src/run/prod.ts:27 middleware staticCompression()',
    '4 src/run/prod.ts:28 middleware (req, res, next) => {...}',
    "5 src/Core.ts:20 middleware express.static(path.join(__dirname, 'public'), staticOptions)"
  ]);
  assert.match(rows[5], /^6 src\/Core\.ts:13 middleware \(req: any/);
  assert.match(rows[6], /^7 src\/Core\.ts:17 middleware cookieParser\(\)/);
  assert.match(health, /^# entry: src\/run\/prod\.ts \(bundler\.prod\.config\.js; run by docker\/start\.sh\)$/m);
  assert.match(health, /^# assumes DASHBOARD_URL unset -> server\.use path "\/" \(src\/run\/prod\.ts:26; env may override\)$/m);
  // The dev entry's cors with options, the outer routes and the settings calls are not layers of this request.
  assert.doesNotMatch(health, /^\d+ .*server\.get/m);
  assert.doesNotMatch(health, /exposedHeaders|x-powered-by|application reference unresolved|application passed to unresolved call|bootstrap execution unresolved|getHttpAdapter/);
  const events = query('POST /api/v1/events');
  assert.deepEqual(outerRows(events), outerRows(health));
  assert.match(events, /^handler src\/health\/health\.controller\.ts:\d+ HealthController\.track$/m);
});

test('Nest keeps outer Express registrations after the attach out and unresolved outer pieces partial', t => {
  const { query, edit } = project(t, outerServer);
  const target = 'GET /api/v1/health';
  // A use after the attach runs after the Nest instance and never wraps its routes.
  edit('src/run/prod.ts', content => content.replace('server.use(await Core.init({}, httpServer, server));',
    "server.use(await Core.init({}, httpServer, server));\n    server.use(cors({ origin: 'late' }));"));
  const late = query(target);
  assert.equal(outerRows(late).length, 5);
  assert.doesNotMatch(late, /origin: 'late'/);
  // A mount path that is neither a literal nor an env read: the rows stay conditional and the answer partial.
  edit('src/run/prod.ts', content => content.replace("process.env.DASHBOARD_URL ?? '/',", 'getBasePath(),'));
  const dynamic = query(target);
  assert.match(dynamic, /^3 src\/run\/prod\.ts:27 middleware staticCompression\(\) .*\[cond\]$/m);
  assert.match(dynamic, /^# partial: outer server\.use path unresolved: getBasePath\(\) \(src\/run\/prod\.ts:26\)$/m);
  assert.doesNotMatch(dynamic, /^# complete/m);
  // A sub-router and a handler value it cannot see into.
  edit('src/run/prod.ts', content => content.replace('server.use(cors());', 'server.use(cors());\nserver.use(express.Router());\nserver.use(handlers[0]);')
    .replace('const server = express();', 'const server = express();\nconst handlers: any[] = [];'));
  const opaque = query(target);
  assert.match(opaque, /# partial: outer server sub-router unresolved: express\.Router\(\)/);
  assert.match(opaque, /outer server handler unresolved: handlers\[0\]/);
  // An attach through a value it cannot resolve, and an un-awaited attach, never complete.
  edit('src/run/prod.ts', content => content.replace('server.use(await Core.init({}, httpServer, server));',
    'const init = (globalThis as any).init ?? Core.init;\n    server.use(await init({}, httpServer, server));'));
  const unknown = query(target);
  assert.doesNotMatch(unknown, /outer server;|^# complete/m);
  assert.match(unknown, /# partial: bootstrap execution unresolved \(src\/Core\.ts:\d+\)/);
  edit('src/run/prod.ts', content => content.replace('const init = (globalThis as any).init ?? Core.init;\n    server.use(await init(',
    'server.use(Core.init('));
  const unawaited = query(target);
  assert.doesNotMatch(unawaited, /outer server;|^# complete/m);
  assert.match(unawaited, /# partial: outer server attach point unresolved: application promise not awaited \(src\/run\/prod\.ts:\d+\)/);
});

test('Nest never picks a library-only entry and falls back to src/main.ts without a production bundler entry', t => {
  const { query, cwd } = project(t, outerServer);
  fs.rmSync(path.join(cwd, 'bundler.prod.config.js'));
  const output = query('GET /api/v1/health');
  assert.match(output, /^# entry: src\/main\.ts \(default\)$/m);
  assert.match(output, /^1 src\/main\.ts:7 middleware cors\(\{ exposedHeaders: 'x-request-id' \}\) \[app; outer server; server\.use; library cors\]$/m);
  assert.doesNotMatch(output, /src\/index\.ts|stripPrefixMiddleware/);
  assert.match(output, /^2 src\/Core\.ts:20 middleware express\.static/m);
});

test('Nest keeps an outer router factory partial and orders uses around an awaited held attach', t => {
  const { query, edit, cwd } = project(t, outerServer);
  const target = 'GET /api/v1/health';
  // A project function returning a router: its own layers are not indexed, so the answer stays partial.
  fs.writeFileSync(path.join(cwd, 'src/legacy-router.ts'),
    "import { Router } from 'express';\nimport cors from 'cors';\n\nexport function createLegacyRouter() {\n  const router = Router();\n  router.use(cors());\n  return router;\n}\n");
  edit('src/run/prod.ts', content => content.replace("import Core from '~/Core';", "import Core from '~/Core';\nimport { createLegacyRouter } from '~/legacy-router';")
    .replace('server.use(cors());', 'server.use(cors());\nserver.use(createLegacyRouter());'));
  const router = query(target);
  assert.match(router, /# partial: outer server handler unresolved: createLegacyRouter\(\)/);
  assert.doesNotMatch(router, /^# complete/m);
  edit('src/run/prod.ts', content => content.replace('\nserver.use(createLegacyRouter());', ''));
  // `const handler = await init(server)`: the factory's uses run at that call, before later uses in the same function.
  edit('src/run/prod.ts', content => content.replace('server.use(await Core.init({}, httpServer, server));',
    "const nestHandler = await Core.init({}, httpServer, server);\n    server.use(cors({ origin: 'mid' }));\n    server.use(nestHandler);"));
  const held = query(target);
  assert.deepEqual(outerRows(held).map(row => row.replace(/ \[.*$/, '')).slice(4), [
    "5 src/Core.ts:20 middleware express.static(path.join(__dirname, 'public'), staticOptions)",
    "6 src/run/prod.ts:39 middleware cors({ origin: 'mid' })"
  ]);
  assert.doesNotMatch(held, /order unresolved/);
});

test('Nest reports outer Express routes only for the requests and methods they answer', t => {
  const { query, edit } = project(t, outerServer);
  edit('src/health/health.controller.ts', content => content.replace("  @Post('events')",
    "  @Get('items/:id')\n  item() {\n    return {};\n  }\n\n  @Post('events')"));
  // A literal route under a parameterized endpoint answers some of its requests.
  edit('src/run/prod.ts', content => content.replace('server.use(cors());', "server.use(cors());\nserver.all('/api/v1/items/me', cors({ origin: 'me' }));"));
  const item = query('GET /api/v1/items/7');
  assert.match(item, /# partial: outer server route depends on request \(src\/run\/prod\.ts:14\)/);
  assert.doesNotMatch(item, /^# complete/m);
  // An env-gated literal route carries its assumption for the requests it matches only.
  edit('src/run/prod.ts', content => content.replace("server.all('/api/v1/items/me', cors({ origin: 'me' }));",
    "if (!process.env.DISABLE_HEALTH_CORS) {\n  server.get('/api/v1/health', cors({ origin: 'health' }));\n}\nserver.head('/api/v1/health', cors({ origin: 'head' }));"));
  const health = query('GET /api/v1/health');
  assert.match(health, /^\d+ src\/run\/prod\.ts:15 middleware cors\(\{ origin: 'health' \}\)/m);
  assert.match(health, /^# assumes DISABLE_HEALTH_CORS unset -> server\.get registered \(src\/run\/prod\.ts:15; env may override\)$/m);
  assert.match(health, /# partial: env default assumed \(src\/run\/prod\.ts:15\)/);
  assert.doesNotMatch(health, /origin: 'head'/);
  const events = query('POST /api/v1/events');
  assert.doesNotMatch(events, /DISABLE_HEALTH_CORS|origin: 'health'/);
  // A HEAD request takes the `head` route and the `get` route.
  const head = query('HEAD /api/v1/health');
  assert.match(head, /middleware cors\(\{ origin: 'health' \}\)/);
  assert.match(head, /middleware cors\(\{ origin: 'head' \}\)/);
});

test('Nest maps a dist/src start script to its source entry', t => {
  const { query, edit, cwd } = project(t, outerServer);
  fs.rmSync(path.join(cwd, 'bundler.prod.config.js'));
  edit('package.json', content => content.replace('"scripts":{', '"scripts":{"start:prod":"node dist/src/run/prod.js",'));
  const output = query('GET /api/v1/health');
  assert.match(output, /^# entry: src\/run\/prod\.ts \(package\.json scripts\.start:prod\)$/m);
  assert.match(output, /^1 src\/run\/prod\.ts:12 middleware stripPrefixMiddleware\(\)/m);
  assert.doesNotMatch(output, /exposedHeaders/);
});

test('Nest follows chained outer server calls and keeps mutated lists, ambiguous mounts and parameter-facing prefixes partial', t => {
  const { query, edit, cwd } = project(t, outerServer);
  const target = 'GET /api/v1/health';
  // Express application methods return the application: every chained use is a layer, in chain order.
  edit('src/run/prod.ts', content => content.replace('server.use(cors());',
    "server.disable('x-powered-by').use(cors()).use(cors({ origin: 'chained' }));"));
  const chained = query(target);
  assert.deepEqual(outerRows(chained).slice(0, 3).map(row => row.replace(/ \[.*$/, '')), [
    '1 src/run/prod.ts:12 middleware stripPrefixMiddleware()',
    '2 src/run/prod.ts:13 middleware cors()',
    "3 src/run/prod.ts:13 middleware cors({ origin: 'chained' })"
  ]);
  assert.doesNotMatch(chained, /reference unresolved/);
  edit('src/run/prod.ts', content => content.replace("server.disable('x-powered-by').use(cors()).use(cors({ origin: 'chained' }));", 'server.use(cors());'));
  // A const handler list that is pushed to may hold handlers out of sight.
  edit('src/run/prod.ts', content => content.replace('server.use(cors());',
    "const extra: any[] = [cors({ origin: 'a' })];\nif (process.env.MORE) extra.push(cors({ origin: 'b' }));\nserver.use(extra);"));
  const pushed = query(target);
  assert.match(pushed, /# partial: outer server handler list unresolved: extra \(src\/run\/prod\.ts:15\)/);
  assert.doesNotMatch(pushed, /^# complete/m);
  edit('src/run/prod.ts', content => content.replace("const extra: any[] = [cors({ origin: 'a' })];\nif (process.env.MORE) extra.push(cors({ origin: 'b' }));\nserver.use(extra);", 'server.use(cors());'));
  // An untyped call result first may be a mount path or a handler.
  edit('src/run/prod.ts', content => content.replace("import cors from 'cors';", "import cors from 'cors';\nimport config from 'config';")
    .replace('server.use(cors());', "server.use(config.get('internal.mountPath'), cors({ origin: 'internal' }));"));
  const ambiguous = query(target);
  assert.match(ambiguous, /# partial: outer server\.use path or handler unresolved: config\.get\('internal\.mountPath'\)/);
  assert.match(ambiguous, /middleware cors\(\{ origin: 'internal' \}\) .*\[cond\]$/m);
  assert.doesNotMatch(ambiguous, /^# complete/m);
  edit('src/run/prod.ts', content => content.replace("server.use(config.get('internal.mountPath'), cors({ origin: 'internal' }));", 'server.use(cors());'));
  // A literal prefix mount facing a route parameter applies to some requests of the endpoint only.
  edit('src/health/health.controller.ts', content => content.replace("  @Post('events')",
    "  @Post('hooks/:provider/events')\n  hook() {\n    return {};\n  }\n\n  @Post('events')"));
  edit('src/run/prod.ts', content => content.replace('server.use(cors());', "server.use(cors());\nserver.use('/api/v1/hooks/stripe', express.raw({ type: 'application/json' }));"));
  const hook = query('POST /api/v1/hooks/stripe/events');
  assert.match(hook, /# partial: app\.use mount depends on request path \(src\/run\/prod\.ts:15\)/);
  assert.doesNotMatch(hook, /^# complete/m);
  // `node -r dotenv/config dist/...`: the preloaded module is not the started script.
  fs.rmSync(path.join(cwd, 'bundler.prod.config.js'));
  edit('package.json', content => content.replace('"scripts":{', '"scripts":{"start:prod":"node -r dotenv/config dist/src/run/prod",'));
  const entry = query(target);
  assert.match(entry, /^# entry: src\/run\/prod\.ts \(package\.json scripts\.start:prod\)$/m);
  assert.doesNotMatch(entry, /exposedHeaders/);
});

test('Nest keeps switch, short-circuit and ternary outer server registrations conditional and partial', t => {
  const { query, edit } = project(t, outerServer);
  edit('src/run/prod.ts', content => content.replace('server.use(cors());', [
    'switch (process.env.NODE_ENV) {',
    "  case 'development': server.use(cors({ origin: 'dev' })); break;",
    "  case 'production': server.use(cors({ origin: 'prod' })); break;",
    '}',
    "process.env.ENABLE_METRICS && server.use(cors({ origin: 'metrics' }));"
  ].join('\n')));
  const output = query('GET /api/v1/health');
  for (const origin of ['dev', 'prod', 'metrics']) {
    assert.match(output, new RegExp(`middleware cors\\(\\{ origin: '${origin}' \\}\\) .*\\[cond\\]$`, 'm'));
  }
  assert.match(output, /^# partial: conditional outer server registration \(src\/run\/prod\.ts:14\)/m);
  assert.doesNotMatch(output, /^# complete/m);
});

test('Nest keeps the outer server entry partial when a production hint names no source file', t => {
  const { query, edit, cwd } = project(t, outerServer);
  const target = 'GET /api/v1/health';
  // One bundler config file holding a dev and a production config is not decided.
  for (const name of ['bundler.dev.config.js', 'bundler.prod.config.js', 'bundler.lib.config.js']) fs.rmSync(path.join(cwd, name));
  fs.writeFileSync(path.join(cwd, 'webpack.config.js'), [
    "const devConfig = { entry: './src/main.ts', mode: 'development', output: { filename: 'dev.js' } };",
    "const prodConfig = { entry: './src/run/prod.ts', mode: 'production', output: { filename: 'main.js' } };",
    'module.exports = [devConfig, prodConfig];'
  ].join('\n'));
  const multi = query(target);
  assert.match(multi, /^# partial: outer server entry unresolved: webpack\.config\.js names no source file/m);
  assert.doesNotMatch(multi, /^# complete/m);
  // A start command whose output directory is not dist/.
  fs.rmSync(path.join(cwd, 'webpack.config.js'));
  fs.rmSync(path.join(cwd, 'docker'), { recursive: true });
  edit('package.json', content => content.replace('"main":"dist/bundle.js",', '').replace('"scripts":{', '"scripts":{"start:prod":"node build/run/prod.js",'));
  const outDir = query(target);
  assert.match(outDir, /^# partial: outer server entry unresolved: package\.json scripts\.start:prod build\/run\/prod\.js names no source file/m);
  assert.doesNotMatch(outDir, /^# complete/m);
});

test('Nest keeps third-party routers, registered-on consts and unresolved alias middleware on the outer server partial', t => {
  const { query, edit } = project(t, outerServer);
  const target = 'GET /api/v1/health';
  edit('package.json', content => content.replace('"cors":"^2.8.5",', '"cors":"^2.8.5","express-promise-router":"^4.1.1",'));
  edit('src/run/prod.ts', content => content.replace("import cors from 'cors';", "import cors from 'cors';\nimport PromiseRouter from 'express-promise-router';")
    .replace('server.use(cors());', [
      'server.use(cors());',
      'function legacyAuth(req: any, _res: any, next: any) { next(); }',
      'function createLegacyRouter() { const r = PromiseRouter(); r.use(legacyAuth); return r; }',
      "server.use('/api', createLegacyRouter());"
    ].join('\n')));
  const factory = query(target);
  assert.match(factory, /# partial: outer server handler unresolved: createLegacyRouter\(\)/);
  assert.doesNotMatch(factory, /^# complete/m);
  edit('src/run/prod.ts', content => content.replace("server.use('/api', createLegacyRouter());", "server.use('/api', PromiseRouter());"));
  const direct = query(target);
  assert.match(direct, /# partial: outer server sub-router unresolved: PromiseRouter\(\)/);
  assert.doesNotMatch(direct, /^# complete/m);
  // A package value that has handlers registered on it holds layers of its own.
  edit('package.json', content => content.replace('"cors":"^2.8.5",', '"cors":"^2.8.5","legacy-app-kit":"^1.0.0",'));
  edit('src/run/prod.ts', content => content.replace("server.use('/api', PromiseRouter());", "const legacy = createLegacyApp();\nlegacy.use(legacyAuth);\nserver.use('/api', legacy);")
    .replace("import cors from 'cors';", "import cors from 'cors';\nimport createLegacyApp from 'legacy-app-kit';"));
  const held = query(target);
  assert.match(held, /# partial: outer server sub-router unresolved: legacy/);
  assert.doesNotMatch(held, /^# complete/m);
  // A tsconfig path alias that resolves nowhere (generated code not built yet) is not a package.
  edit('src/run/prod.ts', content => content.replace("const legacy = createLegacyApp();\nlegacy.use(legacyAuth);\nserver.use('/api', legacy);", 'server.use(auditTrail());')
    .replace("import cors from 'cors';", "import cors from 'cors';\nimport { auditTrail } from '~/generated/audit';"));
  const alias = query(target);
  assert.match(alias, /# partial: outer server middleware import unresolved: ~\/generated\/audit/);
  assert.doesNotMatch(alias, /^# complete/m);
});

test('Nest keeps an outer route partial when parameters face literals on both sides', t => {
  const { query, edit } = project(t, outerServer);
  edit('src/health/health.controller.ts', content => content.replace("  @Post('events')",
    "  @Get('users/:id')\n  user() {\n    return {};\n  }\n\n  @Post('events')"));
  edit('src/run/prod.ts', content => content.replace('server.use(cors());', "server.use(cors());\nserver.get('/api/:version/users/me', cors({ origin: 'me-only' }));"));
  const output = query('GET /api/v1/users/:id');
  assert.match(output, /^# partial: outer server route depends on request \(src\/run\/prod\.ts:14\)/m);
  assert.doesNotMatch(output, /^# complete/m);
  // Different segment counts never meet.
  assert.doesNotMatch(query('GET /api/v1/health'), /outer server route depends on request/);
});
