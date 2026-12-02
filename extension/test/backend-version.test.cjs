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
  const nest = VERIFIED.find(entry => entry.framework === 'nestjs');
  assert.ok(nest);
  assert.equal(nest.evidence, 'test/version-evidence/nest.json');
  assert.equal(nest.profile, undefined);
  assert.ok(nest.versions.length > 0);
  for (const version of nest.versions) {
    assert.equal(report.versions[version]?.match, true, version);
    assert.equal(report.versions[version].installed.core, version, version);
  }
  for (const [version, row] of Object.entries(report.versions)) {
    assert.equal(row.profile, nestProfile(version), version);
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

// Each changed profile branch, replayed from the probe apps at one measured
// version and compared with the runtime trace in the committed evidence.
const profileFixtures = [
  ['7.6.18', ['prefix-for', 'mw-exclude', 'mw-exclude-prefix', 'param-pipes']],
  ['8.4.7', ['prefix-for', 'mw-exclude-prefix', 'wildcard', 'optional_v8_prefix-excluded', 'optional_v8_versioning']],
  ['9.4.3', ['optional_v8_versioning', 'optional_v8_mw-exclude-ver']],
  ['10.4.22', ['prefix-for', 'wildcard', 'optional_v8_prefix-excluded', 'optional_v8_versioning', 'optional_v8_mw-exclude-ver']],
  ['11.1.29', ['wildcard', 'optional_v11_wildcard', 'optional_v8_prefix-excluded', 'optional_v8_mw-exclude-ver']]
];

test('Nest profile branches reproduce the measured runtime layers', t => {
  const report = JSON.parse(fs.readFileSync(nestEvidence, 'utf8'));
  const cases = JSON.parse(fs.readFileSync(path.join(nestProbe.probeDir, 'cases.json'), 'utf8'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-nest-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
  for (const [version, apps] of profileFixtures) {
    const row = report.versions[version];
    assert.equal(row?.match, true, version);
    for (const app of apps) {
      const cwd = path.join(root, `${app}-${version}`);
      fs.mkdirSync(cwd);
      fs.copyFileSync(path.join(nestProbe.probeDir, 'src', `${app}.ts`), path.join(cwd, 'main.ts'));
      fs.copyFileSync(path.join(nestProbe.probeDir, 'src', 'harness.ts'), path.join(cwd, 'harness.ts'));
      const deps = { '@nestjs/common': version, '@nestjs/core': version, '@nestjs/platform-express': version };
      fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: app, dependencies: deps }));
      fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3,
        packages: Object.fromEntries(Object.keys(deps).map(name => [`node_modules/${name}`, { version }])) }));
      for (const spec of cases.filter(item => item.app === app)) {
        const output = execFileSync(process.execPath, [cli, 'query', 'wrappers', `${spec.method} ${spec.path}`], { cwd, env, encoding: 'utf8' });
        const layers = [...output.matchAll(/^\d+ \S+:\d+ \S+ (.+?) \[/gm)].map(match => match[1].replace(/\(.*\)$/s, ''));
        const handler = /^handler \S+:\d+ (\S+)/m.exec(output)?.[1];
        assert.deepEqual([...layers, ...handler ? [handler] : []], row.cases[spec.id].runtime, `${version} ${spec.id}`);
      }
    }
  }
});

test('Nest answers are complete on newly trusted 10.x and 11.x versions and partial on a mismatched adapter', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-nest-version-'));
  const cwd = path.join(root, 'app');
  fs.cpSync(path.join(__dirname, 'fixtures/nest-chain'), cwd, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
  const lock = (core, platform = core) => fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({
    name: 'nest-chain-fixture', lockfileVersion: 2, packages: {
      'node_modules/@nestjs/core': { version: core }, 'node_modules/@nestjs/platform-express': { version: platform }
    }
  }));
  const query = target => execFileSync(process.execPath, [cli, 'query', 'wrappers', target], { cwd, env, encoding: 'utf8' })
    .replace(/^Project: .*\n/m, '')
    .replace(/\(index \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z, /, '(index <timestamp>, ');
  for (const version of ['10.4.22', '11.1.29']) {
    lock(version);
    const output = query('GET /api/records/member/read');
    assert.equal(output, fs.readFileSync(path.join(__dirname, `goldens/backend-nest-${version}.txt`), 'utf8'));
    assert.match(output, /# complete: indexed backend chains\n$/);
  }
  lock('11.1.29', '10.4.22');
  const mismatched = query('GET /api/records/member/read');
  assert.match(mismatched, /# partial: @nestjs\/platform-express 10\.4\.22 does not match @nestjs\/core 11\.1\.29/);
  assert.doesNotMatch(mismatched, /# complete:/);
  lock('11.1.28');
  assert.match(query('GET /api/records/member/read'), /# partial: semantics not verified for @nestjs\/core 11/);
});
