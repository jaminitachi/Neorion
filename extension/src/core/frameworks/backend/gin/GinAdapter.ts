import { BACKEND_INDEX_REVISION } from '../../../../mcp/Index';
import { ginModule, ginRequirement, readPythonManifest } from '../../BackendProbe';
import type { BackendIndex } from '../BackendTypes';
import { loadParser } from '../treesitter/Load';
import { GoPackages } from './GoPackages';
import { GroupFlow } from './GroupFlow';
import { classify } from '../VerifiedVersions';

export async function analyzeGin(root: string) {
  const manifest = readPythonManifest(root, 'go.mod') ?? '';
  const value = ginRequirement(manifest);
  const verified = classify('gin', value).verified &&
    !new RegExp(`^\\s*(?:replace\\s+)?${ginModule.replace(/\./g, '\\.')}\\s+(?:v\\S+\\s+)?=>`, 'm').test(manifest);
  const backend: BackendIndex = {
    framework: 'gin', revision: BACKEND_INDEX_REVISION,
    version: { value, basis: value ? 'lockfile' : 'unknown', verified },
    layers: [], endpoints: [], issues: [],
    notes: ['# not shown: Gin router internals, static files, and 404/405 handlers']
  };
  const parser = await loadParser('go');
  const packages = new GoPackages(root, manifest);
  try {
    packages.read(parser, (file, reason) => backend.issues.push({ file, line: 1, reason }));
    anchoredOrForward(packages, backend);
    for (const file of packages.files) {
      if (file.tree.rootNode.hasError) backend.issues.push({ file: file.path, line: 1, reason: 'Go syntax unresolved' });
    }
    if (!verified) backend.issues.unshift({
      file: 'go.mod', line: 1,
      reason: value ? `semantics not verified for gin ${value}` : 'gin version unknown'
    });
    return { backend, files: packages.files.map(file => file.path) };
  } finally {
    packages.close();
    parser.delete();
  }
}

// Runs the engine-anchored search (GroupFlow with GinReach). When it cannot decide which CLI command serves Gin, or it
// fails (a stack overflow on a very large module), the forward search from main that follows every call (legacy mode)
// runs too. Its answer replaces the anchored one when it found a route (method and path) the anchored search did not, or
// resolved more Gin receivers; the anchored search's command selection partials are then added to every route.
function anchoredOrForward(packages: GoPackages, backend: BackendIndex) {
  const before = backend.issues.slice();
  const prior = new Set(before);
  let failed = false;
  try {
    new GroupFlow(packages, backend).run();
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    failed = true;
  }
  const selection = backend.issues.filter(issue => !prior.has(issue) && /command selection unresolved/.test(issue.reason));
  if (!failed && !selection.length) return;
  const forward: BackendIndex = { ...backend, layers: [], endpoints: [], issues: before };
  new GroupFlow(packages, forward, true).run();
  const routes = (index: BackendIndex) => new Set(index.endpoints.map(endpoint => `${endpoint.method} ${endpoint.path}`));
  const unresolved = (index: BackendIndex) => index.issues.filter(issue => issue.reason.startsWith('Gin receiver unresolved')).length;
  const anchored = routes(backend);
  if (!failed && [...routes(forward)].every(route => anchored.has(route)) && unresolved(forward) >= unresolved(backend)) return;
  backend.layers = forward.layers;
  backend.endpoints = forward.endpoints;
  backend.issues = forward.issues;
  if (failed) backend.issues.unshift({ file: 'go.mod', line: 1, reason: 'Gin call graph analysis failed: every call followed' });
  const ids = backend.endpoints.map(endpoint => endpoint.id);
  if (!ids.length) return;
  const seen = new Set<string>();
  for (const { file, line, reason } of selection) {
    const key = `${file}:${line}:${reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    backend.issues.push({ file, line, reason, endpoints: ids });
  }
}
