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
  unresolved(write('MW = [Middleware(GZipMiddleware)]\n\ndef mk():\n    return MW\n'));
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
  edit('main.go', source => source.replace('func l8(s string) string { return strings.ToUpper(s) }',
    'func l8(s string) string { gin.New().GET("/deep", Endpoint); return strings.ToUpper(s) }'));
  assert.match(query('GET /health'), /# partial: Gin registration call depth exceeded \(main.go:71\)/);
});

test('FastAPI treats code after a helper early return as conditional and follows helper chains', t => {
  const { cwd, query } = wasmProject(t, 'fastapi-review/helpers-global');
  const write = source => fs.writeFileSync(path.join(cwd, 'main.py'), source);
  const header = 'import os\nfrom fastapi import FastAPI, APIRouter\nfrom starlette.middleware.base import BaseHTTPMiddleware\n\n' +
    'class Added(BaseHTTPMiddleware):\n    pass\n\napp = FastAPI()\nr = APIRouter()\n\n@r.get("/x")\ndef x():\n    return {}\n\n' +
    '@app.get("/y")\ndef y():\n    return {}\n\n';
  write(header + 'def setup(app_):\n    if not os.getenv("X"):\n        return\n    app_.add_middleware(Added)\n\nsetup(app)\n');
  const middleware = query('GET /y');
  assert.match(middleware, /^1 main.py:\d+ middleware Added .*\[cond\]$/m);
  assert.doesNotMatch(middleware, /^# complete:/m);
  write(header + 'def routes():\n    if os.getenv("X"):\n        return\n    app.include_router(r)\n\nroutes()\n');
  const include = query('GET /x');
  assert.match(include, /^handler main.py:\d+ x \[cond\]$/m);
  assert.doesNotMatch(include, /^# complete:/m);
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
  const depth = write('func f1(cb func()) { f2(cb) }\nfunc f2(cb func()) { f3(cb) }\nfunc f3(cb func()) { f4(cb) }\n' +
    'func f4(cb func()) { f5(cb) }\nfunc f5(cb func()) { f6(cb) }\nfunc f6(cb func()) { f7(cb) }\nfunc f7(cb func()) { f8(cb) }\n' +
    'func f8(cb func()) { cb() }\nfunc main() { g := gin.New(); f1(func() { g.Use(Auth) }); g.GET("/x", Endpoint) }\n');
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
    Array.from({ length: 8 }, (_, i) => `func f${i + 1}(cb func()) { f${i + 2}(cb) }\n`).join('') +
    'func f9(cb func()) { cb() }\nfunc main() { g = gin.New(); f1(reg); g.GET("/x", Endpoint); g.Run() }\n');
  assert.match(depth, /# partial: Gin registration call depth exceeded/, depth);
  assert.doesNotMatch(depth, /^# complete:/m, depth);
  // An opaque call result is not a function value: a deep non-Gin chain carrying one stays complete.
  const opaque = write('import "fmt"\ntype T struct { s string }\n' +
    Array.from({ length: 8 }, (_, i) => `func f${i + 1}(t *T) { f${i + 2}(t) }\n`).join('') +
    'func f9(t *T) { _ = t.s }\nfunc main() { g := gin.New(); f1(&T{s: fmt.Sprintf("%d", 1)}); g.GET("/x", Endpoint); g.Run() }\n');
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
