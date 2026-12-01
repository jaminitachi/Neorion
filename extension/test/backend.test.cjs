const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const cli = path.resolve(__dirname, '../../neorion/dist/neorion.cjs');
const fixture = path.join(__dirname, 'fixtures/nest-chain');

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-nest-fixture-'));
  const cwd = path.join(root, 'app');
  fs.cpSync(fixture, cwd, { recursive: true });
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
