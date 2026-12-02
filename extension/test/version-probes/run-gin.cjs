#!/usr/bin/env node
'use strict';

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repo = path.resolve(__dirname, '../../..');
const probeDir = path.join(__dirname, 'gin');
const cli = path.resolve(repo, 'neorion/dist/neorion.cjs');
const defaultEvidence = path.resolve(__dirname, '../version-evidence/gin.json');
const defaultVersions = ['v1.4.0', 'v1.5.0', 'v1.6.3', 'v1.7.7', 'v1.8.2', 'v1.9.1', 'v1.10.0', 'latest'];
const cases = JSON.parse(fs.readFileSync(path.join(probeDir, 'cases.json'), 'utf8'));

function goVersion() {
  return spawnSync('go', ['env', 'GOVERSION'], { encoding: 'utf8' }).stdout.trim();
}

function cacheDirs() {
  const sharedMod = process.env.NEORION_GIN_GOMODCACHE || path.join(os.tmpdir(), 'gin-probe-mod');
  const gopath = process.env.NEORION_GIN_GOPATH || path.join(os.tmpdir(), 'gin-probe-gopath');
  fs.mkdirSync(sharedMod, { recursive: true });
  fs.mkdirSync(gopath, { recursive: true });
  return { sharedMod, gopath };
}

function sourceFiles() {
  return fs.readdirSync(probeDir).filter(name => name !== 'go.sum').sort();
}

function casesHash() {
  const hash = crypto.createHash('sha256');
  for (const name of sourceFiles()) {
    hash.update(name);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(probeDir, name)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function resolveLatest() {
  const { sharedMod } = cacheDirs();
  const listed = spawnSync('go', ['list', '-m', '-versions', 'github.com/gin-gonic/gin'], {
    encoding: 'utf8', env: { ...process.env, GOMODCACHE: sharedMod, GOTOOLCHAIN: 'local', GOWORK: 'off' }
  });
  if (listed.status !== 0) throw new Error(`go list failed: ${listed.stderr}`);
  const tags = listed.stdout.trim().split(/\s+/).filter(tag => /^v\d+\.\d+\.\d+$/.test(tag));
  const latest = tags.at(-1);
  if (!latest) throw new Error(`no exact gin tags from go list: ${listed.stdout}`);
  return latest;
}

function copyProbe(dest, includeOptional) {
  fs.mkdirSync(dest, { recursive: true });
  for (const name of sourceFiles()) {
    if (!includeOptional && name.startsWith('optional_')) continue;
    if (name === 'go.mod.tmpl') continue;
    fs.copyFileSync(path.join(probeDir, name), path.join(dest, name));
  }
}

function writeGoMod(dest, version) {
  const tmpl = fs.readFileSync(path.join(probeDir, 'go.mod.tmpl'), 'utf8');
  fs.writeFileSync(path.join(dest, 'go.mod'), tmpl.replace('VERSION', version));
}

function runGo(args, cwd, extra = {}) {
  return spawnSync('go', args, {
    cwd, encoding: 'utf8',
    env: { ...process.env, GOMODCACHE: cacheDirs().sharedMod, GOTOOLCHAIN: 'local', GOWORK: 'off', GOFLAGS: '-mod=mod', GOPATH: cacheDirs().gopath, ...extra.env },
    timeout: extra.timeout ?? 180_000
  });
}

function buildAndRun(dest, version, includeOptional) {
  copyProbe(dest, includeOptional);
  writeGoMod(dest, version);
  const tidy = runGo(['mod', 'tidy'], dest);
  if (tidy.status !== 0) return { ok: false, stage: 'tidy', output: tidy.stdout + tidy.stderr };
  const build = runGo(['build', '-o', path.join(dest, 'fixture')], dest);
  if (build.status !== 0) return { ok: false, stage: 'build', output: build.stdout + build.stderr };
  const run = spawnSync(path.join(dest, 'fixture'), [], {
    cwd: dest, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, HOME: dest }
  });
  return { ok: run.status === 0, stage: 'run', status: run.status, output: (run.stdout || '') + (run.stderr || '') };
}

function parseRuntime(output) {
  const layers = {};
  const handlers = {};
  const meta = {};
  const panics = {};
  for (const line of output.split(/\r?\n/)) {
    const panicked = /^PANIC_CASE (\S+) (.*)$/.exec(line);
    if (panicked) panics[panicked[1]] = panicked[2];
    const layer = /^CASE (\S+) \S+ \S+ (\d+) (\S+)$/.exec(line);
    const handler = /^CASE (\S+) HANDLER (\S+)$/.exec(line);
    const flag = /^CASE (\S+) (LOGGER|RECOVERY|STATUS) (\S+)$/.exec(line);
    if (layer) {
      (layers[layer[1]] ??= [])[Number(layer[2])] = layer[3];
    } else if (handler) {
      handlers[handler[1]] = handler[2];
    } else if (flag) {
      (meta[flag[1]] ??= {})[flag[2].toLowerCase()] = flag[3];
    }
  }
  return { layers, handlers, meta, panics };
}

function parseNeorion(stdout) {
  const layers = [];
  let handler;
  let route;
  for (const line of stdout.split(/\r?\n/)) {
    const routeLine = /^# route: \S+:\d+ (.+)$/.exec(line);
    if (routeLine) route = routeLine[1];
    const layer = /^\d+ \S+:\d+ \S+ (.+?) \[/.exec(line);
    if (layer) layers.push(layer[1]);
    const hand = /^handler \S+:\d+ (\S+)/.exec(line);
    if (hand) handler = hand[1];
  }
  return { layers, handler, route, text: stdout };
}

function query(root, method, urlPath) {
  const result = spawnSync(process.execPath, [cli, 'query', 'wrappers', `${method} ${urlPath}`], {
    cwd: root, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, HOME: path.join(root, '.home'), XDG_CACHE_HOME: path.join(root, '.cache'), NEORION_AUTOBUILD: '0' }
  });
  return parseNeorion(result.stdout || '');
}

function compareCase(spec, runtime, neorion) {
  if (spec.kind === 'default') {
    const logger = runtime.meta.default?.logger === 'true';
    const recovery = runtime.meta.default?.recovery === 'true';
    const expected = ['gin.Logger', 'gin.Recovery'];
    const prefix = neorion.layers.slice(0, 2);
    const match = logger && recovery && JSON.stringify(prefix) === JSON.stringify(expected);
    return { runtime: { logger, recovery, status: runtime.meta.default?.status }, neorion: neorion.layers, match };
  }
  if (spec.kind === 'noroute') {
    const ran = (runtime.layers.noroute || []).includes('NoRoute') && runtime.handlers.noroute === 'HandlerMissing';
    const invented = Boolean(neorion.handler);
    const match = ran && !invented;
    return { runtime: runtime.layers.noroute || [], neorion: neorion.layers.concat(neorion.handler ? [neorion.handler] : []), match };
  }
  const runtimeLayers = [...(runtime.layers[spec.id] || [])];
  if (runtime.handlers[spec.id]) runtimeLayers.push(runtime.handlers[spec.id]);
  const neorionLayers = [...neorion.layers];
  if (neorion.handler) neorionLayers.push(neorion.handler);
  const routeOk = !spec.pattern || neorion.route === spec.pattern;
  const match = routeOk && JSON.stringify(runtimeLayers) === JSON.stringify(neorionLayers);
  return { runtime: runtimeLayers, neorion: neorionLayers, route: neorion.route, match, ...(routeOk ? {} : { diff: `route ${neorion.route} != ${spec.pattern}` }) };
}

function measure(version) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gin-probe-'));
  const optionalDir = path.join(tmp, 'with-optional');
  const coreDir = path.join(tmp, 'core');
  try {
    let used = optionalDir;
    let built = buildAndRun(optionalDir, version, true);
    const optionalFailed = !built.ok && (built.stage === 'build' || built.stage === 'tidy');
    if (optionalFailed) {
      used = coreDir;
      built = buildAndRun(coreDir, version, false);
    }
    if (!built.ok && built.stage !== 'run') {
      return { go: goVersion(), match: false, error: `${built.stage} failed`, output: built.output.slice(0, 2000) };
    }
    if (!built.ok && /PANIC\b/.test(built.output)) {
      // Retry path cases alone later via per-case classification below if core ran.
    }
    const runtime = parseRuntime(built.output);
    // Index once, then query.
    const graph = spawnSync(process.execPath, [cli, 'graph'], {
      cwd: used, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, HOME: path.join(used, '.home'), XDG_CACHE_HOME: path.join(used, '.cache') }
    });
    if (graph.status !== 0) {
      return { go: goVersion(), match: false, error: 'neorion graph failed', output: (graph.stdout + graph.stderr).slice(0, 2000) };
    }
    const recorded = {};
    let allMatch = true;
    for (const spec of cases) {
      if (spec.optional && optionalFailed) {
        recorded[spec.id] = { runtime: 'absent', neorion: 'absent', match: 'absent' };
        continue;
      }
      if (spec.optional && !runtime.handlers[spec.id] && !runtime.layers[spec.id]) {
        recorded[spec.id] = { runtime: 'absent', neorion: 'absent', match: 'absent' };
        continue;
      }
      if (runtime.panics[spec.id]) {
        const neorion = query(used, spec.method, spec.path);
        recorded[spec.id] = {
          runtime: 'panic', error: runtime.panics[spec.id],
          neorion: neorion.layers.concat(neorion.handler ? [neorion.handler] : []),
          route: neorion.route, match: false
        };
        allMatch = false;
        continue;
      }
      if (built.output.includes('\nPANIC ') && !runtime.handlers[spec.id] && spec.kind !== 'default' && spec.kind !== 'noroute' && !runtime.layers[spec.id]) {
        recorded[spec.id] = { runtime: 'panic', neorion: [], match: false };
        allMatch = false;
        continue;
      }
      const neorion = query(used, spec.method, spec.path);
      const compared = compareCase(spec, runtime, neorion);
      recorded[spec.id] = compared;
      if (compared.match !== true && compared.match !== 'absent') allMatch = false;
    }
    // Absent optional cases do not fail the version if every required case matches
    // and optional ones are absent or matching.
    const requiredFailed = cases.some(spec => !spec.optional && recorded[spec.id]?.match !== true);
    const optionalMismatch = cases.some(spec => spec.optional && recorded[spec.id] && recorded[spec.id].match !== true && recorded[spec.id].match !== 'absent');
    allMatch = !requiredFailed && !optionalMismatch;
    // A version with an optional construct that Neorion does not mark partial when
    // the fixture cannot build it is handled by match:'absent' only when build failed.
    const result = { go: goVersion(), cases: recorded, match: allMatch };
    if (!allMatch) {
      result.diff = Object.entries(recorded).filter(([, row]) => row.match !== true && row.match !== 'absent')
        .map(([id, row]) => ({ case: id, ...row }));
    }
    return result;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
const evidencePath = process.argv[2] && !process.argv[2].startsWith('v') && process.argv[2] !== 'latest'
  ? path.resolve(process.argv[2])
  : defaultEvidence;
const requested = process.argv.slice(evidencePath === defaultEvidence && process.argv[2] && (process.argv[2].startsWith('v') || process.argv[2] === 'latest') ? 2
  : process.argv[2] && !process.argv[2].startsWith('v') && process.argv[2] !== 'latest' ? 3 : 2);
const versionsArg = requested.length ? requested : defaultVersions;
const resolved = versionsArg.map(tag => tag === 'latest' ? resolveLatest() : tag);
const unique = [...new Set(resolved)];
const report = { framework: 'gin', probe: 'test/version-probes/gin', casesHash: casesHash(), versions: {} };
for (const version of unique) {
  process.stderr.write(`measuring ${version}\n`);
  const row = measure(version);
  report.versions[version] = row;
  if (version === 'v1.10.0' && !row.match) {
    fs.writeFileSync(evidencePath, JSON.stringify(report, null, 2) + '\n');
    throw new Error('v1.10.0 did not match every case; aborting (fixture or model is wrong)');
  }
}
fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
fs.writeFileSync(evidencePath, JSON.stringify(report, null, 2) + '\n');
process.stdout.write(JSON.stringify({ evidence: evidencePath, versions: Object.fromEntries(Object.entries(report.versions).map(([k, v]) => [k, v.match])) }, null, 2) + '\n');
}

module.exports = { casesHash, probeDir, sourceFiles };
