const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { casesHash } = require('./version-probes/run-gin.cjs');

const repo = path.resolve(__dirname, '../..');
const cli = path.join(repo, 'neorion/dist/neorion.cjs');
const evidence = path.join(__dirname, 'version-evidence/gin.json');

async function loadClassify() {
  return import(pathToFileURL(path.join(__dirname, '../src/core/frameworks/backend/VerifiedVersions.ts')).href);
}

test('classify trusts only exact measured Gin tags and keeps FastAPI and Nest rules', async () => {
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
  assert.equal(classify('nestjs', '7.6.0').verified, true);
  assert.equal(classify('nestjs', '10.0.0').verified, false);
  assert.equal(classify('nestjs', '11.1.18').verified, false);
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
