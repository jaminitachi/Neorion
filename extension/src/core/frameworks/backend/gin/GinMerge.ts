import type { BackendEndpoint, BackendIndex, BackendIssue } from '../BackendTypes';

// Merges the engine-anchored and forward Gin searches (see GinAdapter anchoredOrForward). The forward search (it follows
// every call from main) is the reference: the anchored answer is never more confident than it.
const unresolvedRouter = /^Gin (?:receiver|engine) unresolved/;
const budget = /budget exceeded/;
const siteOf = (issue: BackendIssue) => `${issue.file}:${issue.line}:${issue.reason}`;
const stable = (value: unknown): string => Array.isArray(value) ? `[${value.map(stable).join(',')}]` :
  value && typeof value === 'object' ? `{${Object.keys(value).sort()
    .filter(key => (value as Record<string, unknown>)[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}` :
    JSON.stringify(value) ?? 'undefined';

export function merge(anchored: BackendIndex, forward: BackendIndex, before: BackendIssue[]): BackendIndex {
  const prior = new Set(before);
  const own = (index: BackendIndex) => index.issues.filter(issue => !prior.has(issue));
  // Past its budget the anchored search stopped short (or followed every call anyway): the forward answer is used whole.
  if (own(anchored).some(issue => budget.test(issue.reason))) return forward;

  // A registration site is a method and a file:line. At each site the searches reached, an entry is the whole route
  // (path, handler, flags, and every field of every layer of its chain) with the partials tied to it.
  const siteKey = (endpoint: BackendEndpoint) => `${endpoint.method} ${endpoint.site.file}:${endpoint.site.line}`;
  const shape = (index: BackendIndex, endpoint: BackendEndpoint) =>
    stable({ ...endpoint, id: undefined, chain: endpoint.chain.map(id => index.layers[id]) });
  type Site = { endpoints: BackendEndpoint[]; shapes: string[]; issues: Map<string, Set<string>> };
  const sites = (index: BackendIndex) => {
    const tied = new Map<number, string[]>();
    for (const issue of own(index)) {
      for (const id of issue.endpoints ?? []) {
        if (!tied.has(id)) tied.set(id, []);
        tied.get(id)!.push(siteOf(issue));
      }
    }
    const map = new Map<string, Site>();
    for (const endpoint of index.endpoints) {
      const key = siteKey(endpoint);
      if (!map.has(key)) map.set(key, { endpoints: [], shapes: [], issues: new Map() });
      const site = map.get(key)!;
      const item = shape(index, endpoint);
      site.endpoints.push(endpoint);
      site.shapes.push(item);
      if (!site.issues.has(item)) site.issues.set(item, new Set());
      for (const issue of tied.get(endpoint.id) ?? []) site.issues.get(item)!.add(issue);
    }
    return map;
  };
  const anchoredSites = sites(anchored);
  const forwardSites = sites(forward);
  // A site agrees when the anchored search registered exactly the forward routes there (same multiset of entries) and
  // keeps every partial the forward search tied to them. Otherwise the forward routes stand there, each partial.
  const sorted = (list: string[]) => list.slice().sort().join('\n');
  const sameRoutes = (key: string) => sorted(anchoredSites.get(key)!.shapes) === sorted(forwardSites.get(key)!.shapes);
  const agrees = (key: string) => {
    const mine = anchoredSites.get(key);
    const theirs = forwardSites.get(key)!;
    if (!mine || !sameRoutes(key)) return false;
    return [...theirs.issues].every(([item, issues]) => [...issues].every(issue => mine.issues.get(item)!.has(issue)));
  };
  const agreeing = new Set([...forwardSites.keys()].filter(agrees));
  // A site only the anchored search reached is kept only where the forward search reported it unresolved or stopped
  // before reaching it; it is then partial.
  const forwardStopped = own(forward).some(issue => budget.test(issue.reason));
  const unresolvedAt = new Set(own(forward).filter(issue => /unresolved|exceeded/.test(issue.reason))
    .map(issue => `${issue.file}:${issue.line}`));
  const anchoredOnly = [...anchoredSites.keys()].filter(key => !forwardSites.has(key));
  const rescued = new Set(anchoredOnly.filter(key => {
    const { site } = anchoredSites.get(key)!.endpoints[0];
    return forwardStopped || unresolvedAt.has(`${site.file}:${site.line}`);
  }));
  const forwardUnresolved = new Set(own(forward).filter(issue => unresolvedRouter.test(issue.reason)).map(siteOf));
  const resolvedByForward = own(anchored).some(issue => unresolvedRouter.test(issue.reason) && !forwardUnresolved.has(siteOf(issue)));
  // Every site agrees and the anchored search found nothing else: its answer stands alone, without the forward partials
  // not tied to a route (command selection, callbacks it never had to follow).
  if (agreeing.size === forwardSites.size && !anchoredOnly.length && !resolvedByForward) return anchored;

  const merged: BackendIndex = { ...anchored, layers: [], endpoints: [], issues: before.slice() };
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
  // Forward routes in their registration order (the anchored ones at sites that agree), then the rescued anchored sites.
  const differing: { id: number; what: string }[] = [];
  const done = new Set<string>();
  for (const endpoint of forward.endpoints) {
    const key = siteKey(endpoint);
    if (agreeing.has(key)) {
      if (!done.has(key)) for (const item of anchoredSites.get(key)!.endpoints) take(anchored, item);
      done.add(key);
      continue;
    }
    const id = take(forward, endpoint);
    const mine = anchoredSites.get(key);
    if (mine) {
      const paths = new Set(mine.endpoints.map(item => item.rawPath));
      const theirs = new Set(forwardSites.get(key)!.endpoints.map(item => item.rawPath));
      const path = paths.size !== theirs.size || [...theirs].some(item => !paths.has(item));
      differing.push({ id, what: path ? 'path' : sameRoutes(key) ? 'partials' : 'chain' });
    }
  }
  const onlyAnchored: number[] = [];
  for (const endpoint of anchored.endpoints) {
    if (rescued.has(siteKey(endpoint))) onlyAnchored.push(take(anchored, endpoint));
  }

  const seen = new Set<string>();
  const add = (issue: BackendIssue) => {
    const key = `${siteOf(issue)}:${issue.endpoints ? issue.endpoints.join(',') || 'missing' : ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.issues.push(issue);
  };
  // A route a partial not tied to any route does not apply to (see BackendIssue `except`) is named by its site and path:
  // the merged copy of such a route, from either search, is excepted too.
  const routeKey = (endpoint: BackendEndpoint) => `${siteKey(endpoint)} ${endpoint.rawPath}`;
  for (const source of [forward, anchored]) {
    const mapping = ids.get(source)!;
    for (const issue of own(source)) {
      // A receiver or engine the anchored search left unresolved and the forward search resolved no longer applies.
      if (source === anchored && unresolvedRouter.test(issue.reason) && !forwardUnresolved.has(siteOf(issue))) continue;
      if (!issue.endpoints || !issue.endpoints.length) {
        if (/^no Gin route registration reached/.test(issue.reason) && merged.endpoints.length) continue;
        // Partials not tied to a route (command selection, a callback not followed) apply to the whole answer.
        if (!issue.endpoints && issue.except) {
          const excepted = new Set(issue.except.map(id => routeKey(source.endpoints[id])));
          const except = merged.endpoints.filter(endpoint => excepted.has(routeKey(endpoint))).map(endpoint => endpoint.id);
          add({ ...issue, except: except.length ? except : undefined });
          continue;
        }
        add(issue);
        continue;
      }
      const endpoints = issue.endpoints.flatMap(id => mapping.has(id) ? [mapping.get(id)!] : []);
      if (endpoints.length) add({ ...issue, endpoints });
    }
  }
  for (const { id, what } of differing) {
    const { site } = merged.endpoints[id];
    add({ file: site.file, line: site.line, endpoints: [id],
      reason: `Gin engine-anchored and forward searches disagree on this route's ${what}` });
  }
  for (const id of onlyAnchored) {
    const { site } = merged.endpoints[id];
    add({ file: site.file, line: site.line, endpoints: [id],
      reason: 'Gin route found only by the engine-anchored search: the forward search left it unresolved' });
  }
  return merged;
}
