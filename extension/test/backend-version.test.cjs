const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { casesHash } = require('./version-probes/run-gin.cjs');
const nestProbe = require('./version-probes/run-nest.cjs');

const repo = path.resolve(__dirname, '../..');
const cli = path.join(repo, 'neorion/dist/neorion.cjs');
const evidence = path.join(__dirname, 'version-evidence/gin.json');

async function loadClassify() {
  return import(pathToFileURL(path.join(__dirname, '../src/core/frameworks/backend/VerifiedVersions.ts')).href);
}

test('classify trusts only exact measured Gin tags and keeps the FastAPI rule', async () => {
  const { classify } = await loadClassify();
  for (const tag of ['v1.7.7', 'v1.8.2', 'v1.9.1', 'v1.10.0', 'v1.12.0']) {
    assert.equal(classify('gin', tag).verified, true, tag);
  }
  for (const tag of ['v1.4.0', 'v1.5.0', 'v1.6.3', 'v1.9.0', 'v1.11.0', 'v1.10.0-rc1',
    'v0.0.0-20240101120000-abcdef', 'v1.10.0+incompatible', undefined]) {
    assert.equal(classify('gin', tag).verified, false, String(tag));
  }
  assert.equal(classify('fastapi', '0.79.1').verified, true);
  assert.equal(classify('fastapi', '0.100.0').verified, false);
  assert.equal(classify('fastapi', '0.141.1').verified, false);
});

test('classify picks the Nest profile from the core version and trusts only measured versions', async () => {
  const { classify, VERIFIED } = await loadClassify();
  const nest = VERIFIED.find(entry => entry.framework === 'nestjs');
  assert.deepEqual(classify('nestjs', '7.6.0'), { verified: false, profile: 'nest7' });
  assert.deepEqual(classify('nestjs', '7.6.18'), { verified: true, profile: 'nest7' });
  assert.equal(classify('nestjs', '8.4.7').profile, 'nest8');
  assert.equal(classify('nestjs', '9.3.0').profile, 'nest8');
  assert.equal(classify('nestjs', '9.4.0').profile, 'nest94');
  assert.equal(classify('nestjs', '10.4.22').profile, 'nest94');
  assert.equal(classify('nestjs', '11.1.29').profile, 'nest11');
  assert.equal(classify('nestjs', '12.6.3').profile, 'nest11');
  assert.deepEqual(classify('nestjs', '^10.0.0'), { verified: false, profile: 'nest11' });
  assert.deepEqual(classify('nestjs', undefined), { verified: false, profile: 'nest11' });
  for (const version of nest.versions) assert.equal(classify('nestjs', version).verified, true, version);
  for (const version of ['7.6.0', '10.4.21', '11.1.28', '11.0.0', '12.0.0', '11.1.29-rc.1']) {
    if (!nest.versions.includes(version)) assert.equal(classify('nestjs', version).verified, false, version);
  }
});

test('the Gin verified table matches committed runtime evidence', async () => {
  const { VERIFIED } = await loadClassify();
  const report = JSON.parse(fs.readFileSync(evidence, 'utf8'));
  assert.equal(report.casesHash, casesHash());
  const gin = VERIFIED.find(entry => entry.framework === 'gin');
  assert.ok(gin);
  assert.equal(gin.evidence, 'test/version-evidence/gin.json');
  for (const tag of gin.versions) {
    assert.equal(report.versions[tag]?.match, true, tag);
  }
  for (const [tag, row] of Object.entries(report.versions)) {
    if (row.match !== true) assert.ok(!gin.versions.includes(tag), tag);
  }
});

test('Gin answers are complete on a newly trusted tag and still partial on v1.4.0', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-gin-version-'));
  const cwd = path.join(root, 'app');
  fs.cpSync(path.join(__dirname, 'fixtures/gin-chain'), cwd, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
  const query = (goMod, target) => {
    fs.writeFileSync(path.join(cwd, 'go.mod'), goMod);
    return execFileSync(process.execPath, [cli, 'query', 'wrappers', target], { cwd, env, encoding: 'utf8' })
      .replace(/^Project: .*\n/m, '')
      .replace(/\(index \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z, /, '(index <timestamp>, ');
  };
  const base = fs.readFileSync(path.join(cwd, 'go.mod'), 'utf8');
  const trusted = query(base.replace('v1.10.0', 'v1.9.1'), 'GET /api/v1/nested/:id');
  assert.equal(trusted, fs.readFileSync(path.join(__dirname, 'goldens/backend-gin-v1.9.1.txt'), 'utf8'));
  assert.match(trusted, /# complete: indexed backend chains/);
  const old = query(base.replace('v1.10.0', 'v1.4.0'), 'GET /plain');
  assert.match(old, /# partial: semantics not verified for gin v1\.4\.0/);
});

const hasGo = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;
test('the Gin version matrix can be re-run when NEORION_PROBES=1', { skip: !process.env.NEORION_PROBES || !hasGo }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gin-evidence-'));
  const out = path.join(dir, 'gin.json');
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'version-probes/run-gin.cjs'), out], {
      encoding: 'utf8', stdio: 'inherit', timeout: 300_000
    });
    const committed = JSON.parse(fs.readFileSync(evidence, 'utf8'));
    const fresh = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(fresh.casesHash, committed.casesHash);
    for (const tag of Object.keys(committed.versions)) {
      assert.equal(fresh.versions[tag].match, committed.versions[tag].match, tag);
      for (const id of Object.keys(committed.versions[tag].cases)) {
        assert.equal(fresh.versions[tag].cases[id].match, committed.versions[tag].cases[id].match, `${tag} ${id}`);
        assert.deepEqual(fresh.versions[tag].cases[id].runtime, committed.versions[tag].cases[id].runtime, `${tag} ${id} runtime`);
        assert.deepEqual(fresh.versions[tag].cases[id].neorion, committed.versions[tag].cases[id].neorion, `${tag} ${id} neorion`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const nestEvidence = path.join(__dirname, 'version-evidence/nest.json');

test('the Nest verified table matches committed runtime evidence', async () => {
  const { VERIFIED, nestProfile } = await loadClassify();
  const report = JSON.parse(fs.readFileSync(nestEvidence, 'utf8'));
  assert.equal(report.casesHash, nestProbe.casesHash());
  // A change to the Nest model or the query code needs a new measurement.
  assert.equal(report.modelHash, nestProbe.modelHash(), 'the Nest model changed since the evidence was recorded; re-run run-nest.cjs');
  const nest = VERIFIED.find(entry => entry.framework === 'nestjs');
  assert.ok(nest);
  assert.equal(nest.evidence, 'test/version-evidence/nest.json');
  assert.equal(nest.profile, undefined);
  assert.ok(nest.versions.length > 0);
  for (const version of nest.versions) {
    assert.equal(report.versions[version]?.match, true, version);
    const installed = report.versions[version].installed;
    // The analyzer trusts only this exact package tuple.
    assert.deepEqual([installed.core, installed.common, installed.platformExpress], [version, version, version], version);
  }
  for (const [version, row] of Object.entries(report.versions)) {
    assert.equal(row.profile, nestProfile(version), version);
    // Every measured version installs from a committed lockfile.
    const lock = path.join(nestProbe.probeDir, 'locks', `${version}.json`);
    assert.equal(row.installed.lock, require('node:crypto').createHash('sha256').update(fs.readFileSync(lock)).digest('hex'), version);
    for (const [id, item] of Object.entries(row.cases)) {
      if (item.complete) assert.deepEqual(item.neorion, item.runtime, `${version} ${id} is complete but differs from runtime`);
    }
    if (row.match !== true) assert.ok(!nest.versions.includes(version), version);
  }
});

const hasNpm = spawnSync('npm', ['--version'], { encoding: 'utf8' }).status === 0;
test('the Nest version matrix can be re-run when NEORION_PROBES=1', { skip: !process.env.NEORION_PROBES || !hasNpm }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nest-evidence-'));
  const out = path.join(dir, 'nest.json');
  try {
    const committed = JSON.parse(fs.readFileSync(nestEvidence, 'utf8'));
    execFileSync(process.execPath, [path.join(__dirname, 'version-probes/run-nest.cjs'), out, ...Object.keys(committed.versions)], {
      encoding: 'utf8', stdio: 'inherit', timeout: 3_600_000
    });
    const fresh = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.deepEqual(fresh, committed);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Every probe app at every verified version, replayed offline against the
// runtime trace and the completeness trailer in the committed evidence.
test('Nest answers reproduce the measured runtime layers and trailers at every verified version', async t => {
  const { VERIFIED } = await loadClassify();
  const report = JSON.parse(fs.readFileSync(nestEvidence, 'utf8'));
  const cases = JSON.parse(fs.readFileSync(path.join(nestProbe.probeDir, 'cases.json'), 'utf8'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-nest-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache'), HOME: path.join(root, 'home') };
  const families = new Set();
  for (const version of VERIFIED.find(entry => entry.framework === 'nestjs').versions) {
    const row = report.versions[version];
    assert.equal(row?.match, true, version);
    for (const app of [...new Set(cases.map(spec => spec.app))]) {
      const specs = cases.filter(spec => spec.app === app && row.cases[spec.id].match !== 'absent');
      if (!specs.length) continue;
      const cwd = nestProbe.neorionProject(path.join(root, version), app, row.installed);
      for (const spec of specs) {
        const output = execFileSync(process.execPath, [cli, 'query', 'wrappers', `${spec.method} ${spec.path}`], { cwd, env, encoding: 'utf8' });
        const layers = [...output.matchAll(/^\d+ \S+:\d+ \S+ (.+?) \[/gm)].map(match => match[1].replace(/\(.*\)$/s, ''));
        const handler = /^handler \S+:\d+ (\S+)/m.exec(output)?.[1];
        assert.deepEqual([...layers, ...handler ? [handler] : []], row.cases[spec.id].runtime, `${version} ${spec.id}`);
        // The recorded trailer predates the checker, which may only turn a complete answer partial, with its reason.
        const complete = /^# complete: /m.test(output);
        if (row.cases[spec.id].complete && !complete) {
          assert.match(output, /^# partial: checker: /m, `${version} ${spec.id} trailer`);
          t.diagnostic(`${version} ${spec.id}: ${output.trimEnd().split('\n').at(-1)}`);
        } else assert.equal(complete, row.cases[spec.id].complete, `${version} ${spec.id} trailer`);
        families.add(app);
      }
    }
  }
  assert.deepEqual([...families].sort(), [...new Set(cases.map(spec => spec.app))].sort());
});

test('Nest answers are complete on newly trusted 10.x and 11.x versions and partial on any unmeasured package tuple', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-nest-version-'));
  const cwd = path.join(root, 'app');
  fs.cpSync(path.join(__dirname, 'fixtures/nest-chain'), cwd, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
  const lock = (core, platform = core, common = core) => fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({
    name: 'nest-chain-fixture', lockfileVersion: 2, packages: {
      'node_modules/@nestjs/core': { version: core }, 'node_modules/@nestjs/common': { version: common },
      ...platform ? { 'node_modules/@nestjs/platform-express': { version: platform } } : {}
    }
  }));
  const query = target => execFileSync(process.execPath, [cli, 'query', 'wrappers', target], { cwd, env, encoding: 'utf8' })
    .replace(/^Project: .*\n/m, '')
    .replace(/\(index \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z, /, '(index <timestamp>, ');
  for (const version of ['10.4.22', '11.1.29']) {
    lock(version);
    const output = query('GET /api/records/member/read');
    assert.equal(output, fs.readFileSync(path.join(__dirname, `goldens/backend-nest-${version}.txt`), 'utf8'));
    assert.match(output, /# partial: checker: layer 5 MemberMiddleware not named at main\.ts:105\n$/);
  }
  lock('11.1.29', '10.4.22');
  const mismatched = query('GET /api/records/member/read');
  assert.match(mismatched, /# partial: @nestjs\/platform-express 10\.4\.22 does not match @nestjs\/core 11\.1\.29/);
  assert.doesNotMatch(mismatched, /# complete:/);
  // Same major, other patch: a different Express and path-to-regexp.
  lock('11.1.29', '11.0.0');
  assert.match(query('GET /api/records/member/read'), /# partial: @nestjs\/platform-express 11\.0\.0 does not match @nestjs\/core 11\.1\.29/);
  lock('11.1.29', '11.1.29', '11.1.28');
  assert.match(query('GET /api/records/member/read'), /# partial: @nestjs\/common 11\.1\.28 does not match @nestjs\/core 11\.1\.29/);
  // The adapter version is unknown (no lock entry, no install).
  lock('11.1.29', '');
  const unknown = query('GET /api/records/member/read');
  assert.match(unknown, /# partial: @nestjs\/platform-express version unknown/);
  assert.doesNotMatch(unknown, /# complete:/);
  lock('11.1.28');
  assert.match(query('GET /api/records/member/read'), /# partial: semantics not verified for @nestjs\/core 11/);
});

test('Nest reads installed packages through ancestor node_modules, and an adapter-only change rebuilds the answer', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-nest-ancestor-'));
  const cwd = path.join(root, 'apps', 'app');
  fs.cpSync(path.join(__dirname, 'fixtures/nest-chain'), cwd, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
  const install = (dir, name, version) => {
    fs.mkdirSync(path.join(dir, 'node_modules', name), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
  };
  // The app's lockfile says 11.1.29, but Node resolves 10.4.22 from the
  // workspace root.
  fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries(
    ['@nestjs/core', '@nestjs/common', '@nestjs/platform-express'].map(name => [`node_modules/${name}`, { version: '11.1.29' }])) }));
  for (const name of ['@nestjs/core', '@nestjs/common', '@nestjs/platform-express']) install(root, name, '10.4.22');
  const query = () => execFileSync(process.execPath, [cli, 'query', 'wrappers', 'GET /api/records/member/read'], { cwd, env, encoding: 'utf8' });
  const first = query();
  assert.match(first, /# framework: nestjs 10\.4\.22 \(installed\)/);
  assert.match(first, /^# partial: checker: layer 5 MemberMiddleware not named at main\.ts:105$/m);
  install(root, '@nestjs/platform-express', '10.4.21');
  const changed = query();
  assert.match(changed, /# partial: @nestjs\/platform-express 10\.4\.21 does not match @nestjs\/core 10\.4\.22/);
  assert.doesNotMatch(changed, /# complete:/);
});

// Round-2 review shapes, checked against the exact rows the runtime trace
// recorded (see the prefix-order, prefix-root and mw-early-return probes).
test('Nest reports multi-mount wildcard middleware, a root prefix exclusion with method-bound wildcards, and an early return as partial', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-nest-r2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache'), HOME: path.join(root, 'home') };
  const tuple = version => ({ core: version, common: version, platformExpress: version });
  const run = (version, app, target) => {
    const cwd = nestProbe.neorionProject(path.join(root, version), app, tuple(version));
    const output = execFileSync(process.execPath, [cli, 'query', 'wrappers', target], { cwd, env, encoding: 'utf8' });
    const layers = [...output.matchAll(/^\d+ \S+:\d+ \S+ (.+?) \[/gm)].map(match => match[1].replace(/\(.*\)$/s, ''));
    return { output, layers, complete: /^# complete: /m.test(output) };
  };
  // Overlapping prefix-exclusion mounts: StarMw on both mounts, then AuditMw.
  // More than one mount is partial; a single mount stays complete.
  for (const version of ['9.4.3', '10.4.22', '11.1.29']) {
    const order = run(version, 'optional_v8_prefix-order', 'GET /health/check');
    assert.deepEqual(order.layers, ['StarMw', 'StarMw', 'AuditMw', 'AuditMw'], version);
    assert.match(order.output, /^# partial: middleware mount order uncertain/m, version);
    assert.ok(!order.complete, version);
    assert.ok(run(version, 'optional_v8_prefix-order', 'GET /health').complete, version);
  }
  // `exclude: ['/']`: 9.4 keeps both mounts; 10 and 11 mount only `/`, where a
  // GET-bound wildcard no longer reaches `/api/x`.
  // Either way the method-bound wildcard is partial.
  const root94 = run('9.4.3', 'optional_v8_prefix-root', 'GET /api/x');
  assert.deepEqual(root94.layers, ['StrMw', 'StrMw', 'GetMw']);
  assert.ok(!root94.complete);
  for (const version of ['10.4.22', '11.1.29']) {
    const api = run(version, 'optional_v8_prefix-root', 'GET /api/x');
    assert.deepEqual(api.layers, ['StrMw'], version);
    assert.match(api.output, /^# partial: middleware mount uncertain with root prefix exclusion/m, version);
    const home = run(version, 'optional_v8_prefix-root', 'GET /');
    assert.deepEqual(home.layers, ['StrMw', 'GetMw'], version);
    assert.ok(!home.complete, version);
    // The string form alone mounts once at `/` and stays complete.
    assert.ok(run(version, 'optional_v8_prefix-root', 'POST /api/x').complete, version);
  }
  // A return before a registration in configure() makes it conditional.
  const early = run('11.1.29', 'mw-early-return', 'GET /r');
  assert.deepEqual(early.layers, ['EarlyMw', 'LateMw']);
  assert.match(early.output, /LateMw[^\n]*\[cond\]/);
  assert.match(early.output, /^# partial: conditional middleware registration/m);
  assert.doesNotMatch(early.output, /EarlyMw[^\n]*\[cond\]/);
  assert.ok(!early.complete);
});

// Express 5 reads `*splat` as one or more segments and `{*splat}` as zero or
// more (see the optional_v11_splat-root probe).
test('Nest 11 runs forRoutes("*splat") middleware below `/` but not on `/`, unlike "{*splat}"', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-nest-splat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache'), HOME: path.join(root, 'home') };
  const version = '11.1.29';
  const cwd = nestProbe.neorionProject(root, 'optional_v11_splat-root', { core: version, common: version, platformExpress: version });
  const run = target => {
    const output = execFileSync(process.execPath, [cli, 'query', 'wrappers', target], { cwd, env, encoding: 'utf8' });
    return { layers: [...output.matchAll(/^\d+ \S+:\d+ \S+ (.+?) \[/gm)].map(match => match[1].replace(/\(.*\)$/s, '')),
      complete: /^# complete: /m.test(output) };
  };
  assert.deepEqual(run('GET /'), { layers: ['BraceMw'], complete: true });
  assert.deepEqual(run('GET /x'), { layers: ['SplatMw', 'BraceMw'], complete: true });
});

// Before Nest 10 a global-prefix exclusion is matched against the versioned
// path, so `exclude: ['health']` misses `v1/health` and the route stays at
// `/api/v1/health` (runtime-checked on 8.4.7 and 9.4.3). That is not modelled:
// pre-10 versions report partial, as an unverified version would.
test('Nest before 10 reports a global prefix exclusion combined with versioning as partial', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-nest-exclude-ver-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache'), HOME: path.join(root, 'home') };
  const main = `import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware, VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
@Injectable() class LoggerMiddleware implements NestMiddleware { use(req: unknown, res: unknown, next: () => void) { next(); } }
@Controller('health') class HealthController { @Get() check() {} }
@Controller('cats') class CatsController { @Get() list() {} }
@Module({ controllers: [HealthController, CatsController] })
class AppModule { configure(c: MiddlewareConsumer) { c.apply(LoggerMiddleware).forRoutes(HealthController, CatsController); } }
async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.setGlobalPrefix('api', { exclude: ['health'] });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await app.listen(3000);
}
bootstrap();
`;
  const run = (version, target) => {
    const cwd = path.join(root, version);
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'main.ts'), main);
    const deps = Object.fromEntries(['@nestjs/core', '@nestjs/common', '@nestjs/platform-express'].map(name => [name, version]));
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'app', private: true, dependencies: deps }));
    fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({ name: 'app', lockfileVersion: 3,
      packages: Object.fromEntries(Object.keys(deps).map(name => [`node_modules/${name}`, { version }])) }));
    fs.writeFileSync(path.join(cwd, 'tsconfig.json'), JSON.stringify({ compilerOptions: { experimentalDecorators: true } }));
    return execFileSync(process.execPath, [cli, 'query', 'wrappers', target], { cwd, env, encoding: 'utf8' });
  };
  for (const version of ['8.4.7', '9.3.0', '9.4.3']) {
    for (const target of ['GET /v1/health', 'GET /api/v1/health', 'GET /api/v1/cats']) {
      const output = run(version, target);
      assert.doesNotMatch(output, /^# complete:/m, `${version} ${target}`);
      assert.match(output, /^# partial: .*prefix exclusion with versioning not verified for this version/m, `${version} ${target}`);
    }
  }
  // Nest 10 matches the exclusion against the unversioned path.
  const ten = run('10.4.22', 'GET /v1/health');
  assert.match(ten, /HealthController\.check/);
  assert.match(ten, /^# complete:/m);
});

// A string forRoutes path can reach a parameterized route when the parameter
// takes the literal value (runtime-checked on 11.1.29: `integrations/github`
// runs on `POST /integrations/github/webhook`). That is not modelled: the
// answer is partial instead of dropping the middleware.
test('Nest reports a forRoutes path that overlaps a route parameter as partial', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-nest-param-overlap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache'), HOME: path.join(root, 'home') };
  const version = '11.1.29';
  const write = (cwd, routes) => {
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'main.ts'), `import { Controller, Post, MiddlewareConsumer, Module, RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
function githubSignature(_req: unknown, _res: unknown, next: () => void) { next(); }
@Controller('integrations')
class IntegrationsController {
  @Post(':provider/webhook')
  webhook() { return 'ok'; }
}
@Module({ controllers: [IntegrationsController] })
class AppModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(githubSignature).forRoutes(${routes});
  }
}
async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  await app.listen(3000);
}
bootstrap();
`);
    const deps = Object.fromEntries(['@nestjs/core', '@nestjs/common', '@nestjs/platform-express'].map(name => [name, version]));
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'app', private: true, dependencies: deps }));
    fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({ name: 'app', lockfileVersion: 3,
      packages: Object.fromEntries(Object.keys(deps).map(name => [`node_modules/${name}`, { version }])) }));
    fs.writeFileSync(path.join(cwd, 'tsconfig.json'), JSON.stringify({ compilerOptions: { experimentalDecorators: true } }));
    return cwd;
  };
  const run = (cwd, target) => execFileSync(process.execPath, [cli, 'query', 'wrappers', target], { cwd, env, encoding: 'utf8' });
  const cases = {
    string: "'integrations/github'",
    object: "{ path: 'integrations/github/webhook', method: RequestMethod.POST }"
  };
  for (const [name, routes] of Object.entries(cases)) {
    const output = run(write(path.join(root, name), routes), 'POST /integrations/github/webhook');
    assert.doesNotMatch(output, /^# complete:/m, name);
    assert.match(output, /^# partial: .*middleware path overlap with route parameter not verified/m, name);
  }
  // A literal that cannot match the parameterized route stays complete.
  const unrelated = run(write(path.join(root, 'unrelated'), "'billing/github'"), 'POST /integrations/github/webhook');
  assert.match(unrelated, /^# complete:/m);
});
