#!/usr/bin/env node
'use strict';

// Runs the Nest probe apps against real @nestjs packages and compares the
// layers each request ran with `neorion query wrappers`.
//
//   node run-nest.cjs [--update-locks] [evidence.json] [version ...]
//
// Versions are exact @nestjs/core versions. Each one installs with `npm ci`
// from the committed lockfile nest/locks/<version>.json, so a rerun resolves
// the same package tree. `--update-locks` resolves a version without a lockfile
// (or `<major>.<minor>-latest`) from the registry and writes its lockfile.
// Installs go into os.tmpdir()/nest-probe-* and are removed afterwards. The npm
// cache is shared through NEORION_NEST_NPM_CACHE.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { graph, hashFiles, query, repo } = require('./common.cjs');

const probeDir = path.join(__dirname, 'nest');
const defaultEvidence = path.resolve(__dirname, '../version-evidence/nest.json');
const defaultVersions = ['7.6.18', '8.4.7', '9.3.0', '9.4.3', '10.4.22', '11.1.29', '11.2.12', '12.6.3'];
const lockDir = path.join(probeDir, 'locks');
// The answers depend on the Nest model and on the query code as well as the
// probe apps, so the evidence records a hash of both.
const modelFiles = [
  'extension/src/core/frameworks/backend/PathMatch.ts',
  'extension/src/core/frameworks/backend/RunEnv.ts',
  'extension/src/core/frameworks/backend/VerifiedVersions.ts',
  'extension/src/mcp/BackendQuery.ts',
  'extension/test/version-probes/common.cjs',
  'extension/test/version-probes/run-nest.cjs',
  ...fs.readdirSync(path.join(repo, 'extension/src/core/frameworks/backend/nest')).filter(name => name.endsWith('.ts')).sort()
    .map(name => `extension/src/core/frameworks/backend/nest/${name}`)
];
const sanityVersion = '7.6.18';
const cases = JSON.parse(fs.readFileSync(path.join(probeDir, 'cases.json'), 'utf8'));
const exact = /^\d+\.\d+\.\d+$/;

function sourceFiles(dir = probeDir, base = '') {
  return fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    .flatMap(entry => entry.isDirectory()
      ? sourceFiles(path.join(dir, entry.name), base + entry.name + '/')
      : [base + entry.name]);
}

function casesHash() {
  return hashFiles(probeDir, sourceFiles());
}

function modelHash() {
  return hashFiles(repo, modelFiles);
}

const sha256 = file => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function npmCache() {
  const dir = process.env.NEORION_NEST_NPM_CACHE || path.join(os.tmpdir(), 'nest-probe-npm-cache');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function npm(args, cwd, timeout = 600_000) {
  return spawnSync('npm', [...args, '--cache', npmCache(), '--no-audit', '--no-fund', '--loglevel=error'], {
    cwd, encoding: 'utf8', timeout, env: { ...process.env, npm_config_update_notifier: 'false' }
  });
}

function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] - right[i];
  return 0;
}

function resolveVersion(spec) {
  if (exact.test(spec)) return spec;
  const minor = /^(\d+\.\d+)-latest$/.exec(spec);
  if (!minor) throw new Error(`unsupported version spec ${spec}`);
  const listed = npm(['view', '@nestjs/core', 'versions', '--json'], os.tmpdir(), 120_000);
  if (listed.status !== 0) throw new Error(`npm view failed: ${listed.stderr}`);
  const matches = JSON.parse(listed.stdout).filter(version => exact.test(version) && version.startsWith(minor[1] + '.'));
  const latest = matches.sort(compareVersions).at(-1);
  if (!latest) throw new Error(`no published @nestjs/core ${minor[1]}.x`);
  return latest;
}

function installedVersion(dir, name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8')).version;
  } catch {
    return undefined;
  }
}

function install(dir, version, updateLocks) {
  const major = Number(version.split('.')[0]);
  const manifest = fs.readFileSync(path.join(probeDir, 'package.json.tmpl'), 'utf8')
    .replaceAll('VERSION', version)
    .replace('REFLECT', major >= 10 ? '0.2.2' : '0.1.14')
    .replace('RXJS', major >= 8 ? '7.8.2' : '6.6.7');
  fs.writeFileSync(path.join(dir, 'package.json'), manifest);
  const lock = path.join(lockDir, `${version}.json`);
  let result;
  if (fs.existsSync(lock)) {
    fs.copyFileSync(lock, path.join(dir, 'package-lock.json'));
    result = npm(['ci', '--ignore-scripts'], dir);
  } else if (updateLocks) {
    result = npm(['install', '--ignore-scripts'], dir);
    if (result.status === 0) {
      fs.mkdirSync(lockDir, { recursive: true });
      fs.copyFileSync(path.join(dir, 'package-lock.json'), lock);
    }
  } else {
    throw new Error(`no lockfile ${path.relative(repo, lock)}; run with --update-locks to resolve ${version}`);
  }
  if (result.status !== 0) throw new Error(`npm install ${version} failed: ${(result.stdout + result.stderr).slice(0, 2000)}`);
  return {
    lock: sha256(lock),
    core: installedVersion(dir, '@nestjs/core'),
    common: installedVersion(dir, '@nestjs/common'),
    platformExpress: installedVersion(dir, '@nestjs/platform-express'),
    express: installedVersion(dir, 'express')
  };
}

function transpile(source) {
  const ts = require(path.join(repo, 'extension/node_modules/typescript'));
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021,
      experimentalDecorators: true, emitDecoratorMetadata: true, esModuleInterop: true
    }
  }).outputText;
}

function apps() {
  return [...new Set(cases.map(spec => spec.app))];
}

function parseRuntime(output) {
  const layers = {};
  const status = {};
  for (const line of output.split(/\r?\n/)) {
    const code = /^CASE (\S+) STATUS (\d+)$/.exec(line);
    const layer = /^CASE (\S+) (\d+) (\S+)$/.exec(line);
    if (code) status[code[1]] = Number(code[2]);
    else if (layer) (layers[layer[1]] ??= [])[Number(layer[2])] = layer[3];
  }
  return { layers, status };
}

function runApp(dir, app) {
  const run = spawnSync(process.execPath, [path.join(dir, `${app}.js`)], {
    cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, NODE_ENV: 'production' }
  });
  return { ok: run.status === 0, status: run.status, output: (run.stdout || '') + (run.stderr || '') };
}

// Each app is indexed as its own project, with a lockfile that pins the
// installed versions.
function neorionProject(root, app, installed) {
  const dir = path.join(root, app);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(probeDir, 'src', `${app}.ts`), path.join(dir, 'main.ts'));
  fs.copyFileSync(path.join(probeDir, 'src', 'harness.ts'), path.join(dir, 'harness.ts'));
  const deps = { '@nestjs/common': installed.common, '@nestjs/core': installed.core, '@nestjs/platform-express': installed.platformExpress };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `nest-probe-${app}`, private: true, dependencies: deps }) + '\n');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: `nest-probe-${app}`, lockfileVersion: 3,
    packages: Object.fromEntries(Object.entries(deps).map(([name, version]) => [`node_modules/${name}`, { version }]))
  }) + '\n');
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { experimentalDecorators: true, emitDecoratorMetadata: true, target: 'ES2021', module: 'commonjs' }
  }) + '\n');
  return dir;
}

// Neorion prints instances as `Name(new)` and calls as `name(args)`. The probe
// records the bare name each layer pushes.
const bare = name => name.replace(/\(.*\)$/s, '');

async function measure(version, updateLocks) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nest-probe-'));
  try {
    const installDir = path.join(tmp, 'install');
    fs.mkdirSync(installDir);
    const installed = install(installDir, version, updateLocks);
    if (installed.core !== version) throw new Error(`installed @nestjs/core ${installed.core}, expected ${version}`);
    const { nestProfile } = await import(pathToFileURL(path.join(repo, 'extension/src/core/frameworks/backend/VerifiedVersions.ts')).href);
    fs.writeFileSync(path.join(installDir, 'harness.js'), transpile(fs.readFileSync(path.join(probeDir, 'src/harness.ts'), 'utf8')));
    fs.copyFileSync(path.join(probeDir, 'cases.json'), path.join(installDir, 'cases.json'));
    const recorded = {};
    const appErrors = {};
    for (const app of apps()) {
      const specs = cases.filter(spec => spec.app === app);
      const since = specs.find(spec => spec.since)?.since;
      if (since && compareVersions(installed.common, since) < 0) {
        for (const spec of specs) recorded[spec.id] = { runtime: 'absent', neorion: 'absent', match: 'absent' };
        continue;
      }
      fs.writeFileSync(path.join(installDir, `${app}.js`), transpile(fs.readFileSync(path.join(probeDir, 'src', `${app}.ts`), 'utf8')));
      const ran = runApp(installDir, app);
      const runtime = parseRuntime(ran.output);
      if (!ran.ok) appErrors[app] = ran.output.split(/\r?\n/).filter(line => !line.startsWith('CASE ')).slice(0, 12).join('\n');
      const projectDir = neorionProject(path.join(tmp, 'neorion'), app, installed);
      let built = graph(projectDir);
      if (built.status !== 0) built = graph(projectDir);
      if (built.status !== 0) throw new Error(`neorion graph failed for ${app}: ${(built.stdout + built.stderr).slice(0, 2000)}`);
      for (const spec of specs) {
        // A query that times out on a loaded machine prints nothing; retry it
        // rather than record an empty chain.
        let neorion = query(projectDir, spec.method, spec.path);
        for (let attempt = 0; attempt < 2 && !/^# wrappers /m.test(neorion.text); attempt++) {
          neorion = query(projectDir, spec.method, spec.path);
        }
        if (!/^# wrappers /m.test(neorion.text)) throw new Error(`neorion query failed for ${spec.id}`);
        const neorionLayers = neorion.layers.map(bare);
        if (neorion.handler) neorionLayers.push(neorion.handler);
        if (!ran.ok && !(spec.id in runtime.status)) {
          recorded[spec.id] = { runtime: 'error', neorion: neorionLayers, match: false, error: appErrors[app] };
          continue;
        }
        const runtimeLayers = runtime.layers[spec.id] || [];
        const match = JSON.stringify(runtimeLayers) === JSON.stringify(neorionLayers);
        const complete = /^# complete: /m.test(neorion.text);
        recorded[spec.id] = { runtime: runtimeLayers, status: runtime.status[spec.id], neorion: neorionLayers, route: neorion.route, complete, match };
      }
    }
    const match = cases.every(spec => recorded[spec.id].match === true || spec.since && recorded[spec.id].match === 'absent');
    const result = { profile: nestProfile(version), installed, cases: recorded, match };
    if (!match) {
      result.diff = Object.entries(recorded).filter(([, row]) => row.match !== true && row.match !== 'absent')
        .map(([id, row]) => ({ case: id, runtime: row.runtime, neorion: row.neorion }));
    }
    return result;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const updateLocks = args[0] === '--update-locks' && !!args.shift();
  const evidencePath = args[0] && args[0].endsWith('.json') ? path.resolve(args.shift()) : defaultEvidence;
  const requested = args.length ? args : defaultVersions;
  const versions = [...new Set(requested.map(spec => {
    if (!exact.test(spec) && !updateLocks) throw new Error(`${spec} is not an exact version; pass --update-locks to resolve it`);
    return resolveVersion(spec);
  }))];
  const report = { framework: 'nestjs', probe: 'test/version-probes/nest', casesHash: casesHash(), modelHash: modelHash(), versions: {} };
  for (const version of versions) {
    process.stderr.write(`measuring @nestjs/core ${version}\n`);
    report.versions[version] = await measure(version, updateLocks);
    process.stderr.write(`  match: ${report.versions[version].match}\n`);
    if (version === sanityVersion && !report.versions[version].match) {
      fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
      fs.writeFileSync(evidencePath, JSON.stringify(report, null, 2) + '\n');
      throw new Error(`${sanityVersion} did not match every case; aborting (fixture or model is wrong)`);
    }
  }
  fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
  fs.writeFileSync(evidencePath, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ evidence: evidencePath,
    versions: Object.fromEntries(Object.entries(report.versions).map(([k, v]) => [k, v.match])) }, null, 2) + '\n');
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = { casesHash, modelHash, neorionProject, probeDir, sourceFiles };
