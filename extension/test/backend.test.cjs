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
  return { run, edit, query };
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
