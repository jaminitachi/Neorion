import type { BackendEndpoint, BackendIndex, BackendIssue } from '../BackendTypes';

// Merges the engine-anchored and forward Gin searches (see GinAdapter anchoredOrForward).
const unresolvedRouter = /^Gin (?:receiver|engine) unresolved/;
const siteOf = (issue: BackendIssue) => `${issue.file}:${issue.line}:${issue.reason}`;

export function merge(anchored: BackendIndex, forward: BackendIndex, before: BackendIssue[]): BackendIndex {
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
  // A registration site is a method and a file:line. Both searches run the same call there; when they reach it with
  // different paths (one resolved a prefix the other left unknown, or one saw a path the other did not), they disagree
  // about which route it is, and the routes are not merged as different routes.
  const siteKey = (endpoint: BackendEndpoint) => `${endpoint.method} ${endpoint.site.file}:${endpoint.site.line}`;
  const paths = (index: BackendIndex) => {
    const map = new Map<string, Set<string>>();
    for (const endpoint of index.endpoints) {
      const key = siteKey(endpoint);
      if (!map.has(key)) map.set(key, new Set());
      map.get(key)!.add(endpoint.rawPath);
    }
    return map;
  };
  const anchoredPaths = paths(anchored);
  const sitesDiffer = new Set<string>();
  for (const [key, set] of paths(forward)) {
    const own = anchoredPaths.get(key);
    if (own && (own.size !== set.size || [...set].some(path => !own.has(path)))) sitesDiffer.add(key);
  }
  // Routes the anchored search missed (at a site it never reached), and routes both found whose chains or handlers never
  // agree or whose site the two searches saw with different paths.
  const missing = new Set<string>();
  const differs = new Set<string>();
  const pathDiffers = new Set<string>();
  for (const endpoint of forward.endpoints) {
    const key = keyOf(endpoint);
    if (sitesDiffer.has(siteKey(endpoint))) {
      differs.add(key);
      pathDiffers.add(key);
      continue;
    }
    const own = anchoredShapes.get(key);
    if (!own) missing.add(key);
    else if (![...forwardShapes.get(key)!].some(item => own.has(item))) differs.add(key);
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
  const differing: { id: number; path: boolean }[] = [];
  const done = new Set<string>();
  for (const endpoint of forward.endpoints) {
    const key = keyOf(endpoint);
    if (missing.has(key) || differs.has(key)) {
      const id = take(forward, endpoint);
      fromForward.push(id);
      if (differs.has(key)) differing.push({ id, path: pathDiffers.has(key) });
    } else if (!done.has(key)) {
      for (const own of anchored.endpoints) if (keyOf(own) === key) take(anchored, own);
    }
    done.add(key);
  }
  for (const endpoint of anchored.endpoints) {
    if (!done.has(keyOf(endpoint)) && !sitesDiffer.has(siteKey(endpoint))) take(anchored, endpoint);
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
  for (const { id, path } of differing) {
    const { site } = merged.endpoints[id];
    add({ file: site.file, line: site.line, endpoints: [id],
      reason: `Gin engine-anchored and forward searches disagree on this route's ${path ? 'path' : 'chain'}` });
  }
  return merged;
}
