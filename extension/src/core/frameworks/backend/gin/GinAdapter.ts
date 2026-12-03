import { BACKEND_INDEX_REVISION } from '../../../../mcp/Index';
import { ginModule, ginRequirement, readPythonManifest } from '../../BackendProbe';
import type { BackendEndpoint, BackendIndex, BackendIssue } from '../BackendTypes';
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

// The engine-anchored search (GroupFlow with GinReach) only skips calls that cannot register routes; it never replaces
// the forward search from main that follows every call (legacy mode). Both run. The anchored answer stands alone when it
// has every route the forward search found, with the same chain and handler, and the forward search resolved no Gin
// receiver or engine the anchored search left unresolved. Otherwise the answers are merged:
// - routes found by both keep the anchored answer when it is the same; when the chains or handlers differ, the forward
//   one (it follows every call) is kept and the route is partial;
// - routes only one search found are kept (union), with that search's issues;
// - receiver and engine hints the forward search resolved are dropped;
// - the anchored command selection partials are added to every route taken from the forward search.
// A stack overflow of either search (a very large module) leaves the other's answer, with a partial naming it.
function anchoredOrForward(packages: GoPackages, backend: BackendIndex) {
  const before = backend.issues.slice();
  const attempt = (legacy: boolean): BackendIndex | undefined => {
    const index: BackendIndex = { ...backend, layers: [], endpoints: [], issues: before.slice() };
    try {
      new GroupFlow(packages, index, legacy).run();
      return index;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  };
  const anchored = attempt(false);
  const forward = attempt(true);
  const result = !anchored ? forward : !forward ? anchored : merge(anchored, forward, before);
  if (!result) throw new RangeError('Gin route analysis exceeded the call stack');
  backend.layers = result.layers;
  backend.endpoints = result.endpoints;
  backend.issues = result.issues;
  const failed = !anchored ? 'Gin call graph analysis failed: every call followed' :
    !forward ? 'Gin forward search failed: only calls that may reach Gin followed' : undefined;
  if (failed) backend.issues.unshift({ file: 'go.mod', line: 1, reason: failed });
}

const unresolvedRouter = /^Gin (?:receiver|engine) unresolved/;
const siteOf = (issue: BackendIssue) => `${issue.file}:${issue.line}:${issue.reason}`;

function merge(anchored: BackendIndex, forward: BackendIndex, before: BackendIssue[]): BackendIndex {
  // A route is its method, path and registration site. Several mains or CLI commands may register it; the forward search
  // keeps every command that may reach Gin, the anchored search only those whose hooks do. A route is covered when the
  // anchored search registered it at least once with a chain and handler the forward search also found for it.
  const keyOf = (endpoint: BackendEndpoint) => `${endpoint.method} ${endpoint.rawPath} ${endpoint.site.file}:${endpoint.site.line}`;
  const shape = (index: BackendIndex, endpoint: BackendEndpoint) => JSON.stringify([
    endpoint.handler, endpoint.flags ?? [],
    endpoint.chain.map(id => {
      const { kind, name, file, line, scope, flags } = index.layers[id];
      return [kind, name, file, line, scope, flags ?? []];
    })
  ]);
  const shapes = (index: BackendIndex) => {
    const map = new Map<string, Set<string>>();
    for (const endpoint of index.endpoints) {
      const key = keyOf(endpoint);
      if (!map.has(key)) map.set(key, new Set());
      map.get(key)!.add(shape(index, endpoint));
    }
    return map;
  };
  const anchoredShapes = shapes(anchored);
  const forwardShapes = shapes(forward);
  // Routes the anchored search missed, and routes both found whose chains or handlers never agree.
  const missing = new Set<string>();
  const differs = new Set<string>();
  for (const [key, set] of forwardShapes) {
    const own = anchoredShapes.get(key);
    if (!own) missing.add(key);
    else if (![...set].some(item => own.has(item))) differs.add(key);
  }
  const forwardUnresolved = new Set(forward.issues.filter(issue => unresolvedRouter.test(issue.reason)).map(siteOf));
  const resolvedByForward = anchored.issues.some(issue => unresolvedRouter.test(issue.reason) && !forwardUnresolved.has(siteOf(issue)));
  if (!missing.size && !differs.size && !resolvedByForward) return anchored;

  const merged: BackendIndex = { ...anchored, layers: [], endpoints: [], issues: before.slice() };
  const prior = new Set(before);
  const layerIds = new Map<object, number>();
  const ids = new Map<BackendIndex, Map<number, number>>([[anchored, new Map()], [forward, new Map()]]);
  const take = (source: BackendIndex, endpoint: BackendEndpoint) => {
    const id = merged.endpoints.length;
    const chain = endpoint.chain.map(layerId => {
      const layer = source.layers[layerId];
      if (!layerIds.has(layer)) {
        layerIds.set(layer, merged.layers.length);
        merged.layers.push(layer);
      }
      return layerIds.get(layer)!;
    });
    merged.endpoints.push({ ...endpoint, id, chain });
    ids.get(source)!.set(endpoint.id, id);
    return id;
  };
  // Forward routes in their registration order (the anchored ones where they cover the route), then routes only the
  // anchored search found.
  const fromForward: number[] = [];
  const differing: number[] = [];
  const done = new Set<string>();
  for (const endpoint of forward.endpoints) {
    const key = keyOf(endpoint);
    if (missing.has(key) || differs.has(key)) {
      const id = take(forward, endpoint);
      fromForward.push(id);
      if (differs.has(key)) differing.push(id);
    } else if (!done.has(key)) {
      for (const own of anchored.endpoints) if (keyOf(own) === key) take(anchored, own);
    }
    done.add(key);
  }
  for (const endpoint of anchored.endpoints) {
    if (!done.has(keyOf(endpoint))) take(anchored, endpoint);
  }

  const anchoredGlobal = new Set(anchored.issues.filter(issue => !issue.endpoints).map(siteOf));
  const seen = new Set<string>();
  const add = (issue: BackendIssue) => {
    const key = `${siteOf(issue)}:${issue.endpoints ? issue.endpoints.join(',') || 'missing' : ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.issues.push(issue);
  };
  for (const source of [anchored, forward]) {
    const mapping = ids.get(source)!;
    for (const issue of source.issues) {
      if (prior.has(issue)) continue;
      // A receiver or engine the anchored search left unresolved and the forward search resolved no longer applies.
      if (source === anchored && unresolvedRouter.test(issue.reason) && !forwardUnresolved.has(siteOf(issue))) continue;
      if (!issue.endpoints || !issue.endpoints.length) {
        if (/^no Gin route registration reached/.test(issue.reason) && merged.endpoints.length) continue;
        // A partial of every forward answer (its command selection, a callback it could not follow) applies to the
        // routes taken from it, unless the anchored search reports it too.
        if (source === forward && !issue.endpoints && !anchoredGlobal.has(siteOf(issue))) {
          add({ ...issue, endpoints: fromForward });
          continue;
        }
        add(issue);
        continue;
      }
      const endpoints = issue.endpoints.flatMap(id => mapping.has(id) ? [mapping.get(id)!] : []);
      if (endpoints.length) add({ ...issue, endpoints });
    }
  }
  if (fromForward.length) {
    for (const issue of anchored.issues) {
      if (!prior.has(issue) && /command selection unresolved/.test(issue.reason)) {
        add({ file: issue.file, line: issue.line, reason: issue.reason, endpoints: fromForward });
      }
    }
  }
  for (const id of differing) {
    const { site } = merged.endpoints[id];
    add({ file: site.file, line: site.line, reason: 'Gin engine-anchored and forward searches disagree on this route\'s chain', endpoints: [id] });
  }
  return merged;
}
