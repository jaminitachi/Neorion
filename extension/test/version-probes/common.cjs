'use strict';

// Helpers shared by the framework version probes. Each probe keeps its own
// fixture directory, and its casesHash covers only the files in that directory.

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const repo = path.resolve(__dirname, '../../..');
const cli = path.resolve(repo, 'neorion/dist/neorion.cjs');

function hashFiles(dir, names) {
  const hash = crypto.createHash('sha256');
  for (const name of names) {
    hash.update(name);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(dir, name)));
    hash.update('\0');
  }
  return hash.digest('hex');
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
    cwd: root, encoding: 'utf8', timeout: 300_000,
    env: { ...process.env, HOME: path.join(root, '.home'), XDG_CACHE_HOME: path.join(root, '.cache'), NEORION_AUTOBUILD: '0' }
  });
  return parseNeorion(result.stdout || '');
}

function graph(root) {
  return spawnSync(process.execPath, [cli, 'graph'], {
    cwd: root, encoding: 'utf8', timeout: 600_000,
    env: { ...process.env, HOME: path.join(root, '.home'), XDG_CACHE_HOME: path.join(root, '.cache') }
  });
}

module.exports = { cli, graph, hashFiles, parseNeorion, query, repo };
