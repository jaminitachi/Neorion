import type { BackendIndex, BackendIssue } from '../core/frameworks/backend/BackendTypes';
import { compareGinPaths, matchGinPath, matchPath, matchStarlettePath, starletteUuidDependent } from '../core/frameworks/backend/PathMatch';
import type { QueryResult, QueryRow } from './Graph';

const row = (text: string, ...files: string[]): QueryRow => ({ text, files });
const pinned = (entry: QueryRow): QueryRow => ({ ...entry, pinned: true });
// The security scheme classes FastAPI ships (fastapi.security).
const securityScheme = /^(?:APIKey(?:Header|Query|Cookie|Base)|HTTP(?:Bearer|Basic|Digest|Base)|OAuth2\w*|OpenIdConnect|SecurityBase)$/;
const label = (method: string, path: string) => `${method} ${path}`;

// A catch-all route (`*`, `*name`, `{*name}`, `(.*)`, a Gin `*name`, a Starlette `{name:path}` or mount) answers
// only requests no other route takes.
const catchAll = /(?:^|\/)(?:\*\w*|\{\*\w*\}|:?\w*\(\.\*\)|\{\w+:path\})(?:\/|$)/;
// Registrations that leave a part of the route table unknown. Nest reports its controller and module lists for the
// whole app. A FastAPI include_router or mount target, a Gin router, group or engine handed to an unresolved call, or a
// RouterModule tree counts when no indexed route carries it (the adapters' "may explain a missing route" marker) or when
// the catch-all itself does (it sits in the catch-all's own group). Adapter-wide analysis limits (budgets, depth,
// recursion, call graph failures, a registration function passed to an unknown call) never count: large apps almost
// always carry some.
// Only a generic fallback is suspect: a catch-all with no literal segment before its wildcard, or any Nest wildcard
// route (Nest orders them by module and controller; they are typically not-found handlers). A catch-all under a literal
// prefix (a Gin `/proxy/*p`, a Starlette `/pools/{name:path}`, a mount at `/auth`) is the handler unless a counted issue
// can add routes under an overlapping prefix: its recorded literal prefix, or, when none is known, its carrying the
// catch-all (the same router). A Gin issue without a prefix sits on the engine root (or an unresolved group): it
// overlaps a catch-all registered on the root itself, not one in a group. Only an issue that can add unknown routes
// (an unresolved registration call, include or mount target) counts there; one that only leaves the semantics of
// indexed routes unverified (a router subclass member or constructor arguments) cannot shadow such a route.
const moduleGap = /^(?:controllers? (?:decorator |metadata )?unresolved|inherited (?:module configuration|controller routes) unresolved|(?:dynamic )?module (?:imports?|metadata) unresolved|(?:module imports|controllers) assume |dynamic module metadata depends on runtime)/;
const ginCall = /^unresolved registration call /;
const addsRoutes = /^(?:RouterModule (?:paths?|module) unresolved|unresolved registration call |included router unresolved|router passed to an unresolved call|mounted sub-application not indexed)/;
const routerGap = /^(?:RouterModule (?:paths?|module) unresolved|unresolved registration call |included router unresolved|router passed to an unresolved call|mounted sub-application not indexed|router constructor arguments unresolved|APIRouter subclass .+ (?:not resolved|call arguments unresolved)$)/;

export function backendWrappers(index: BackendIndex, target: string, expired: () => boolean) {
  const request = /^(\w+)\s+(\/.*)$/.exec(target);
  const method = request?.[1].toUpperCase();
  const path = request?.[2] ?? target;
  const patternQuery = /(?:^|\/):\w+|[{}\[\]]/.test(path);
  const gin = index.framework === 'gin';
  const ginTarget = path.replace(/([\[{])(\w+)[\]}]/g, ':$2');
  const starlette = index.framework === 'fastapi' && !patternQuery;
  const alternate = path.length > 1 && (path.endsWith('/') ? path.slice(0, -1) : path + '/');
  const endpoints: BackendIndex['endpoints'] = [];
  const redirects = [];
  let wrongMethod = false;
  // Lazy routes (FastAPI) of entries this request does not match: they exist only after an earlier request loaded them.
  const dormant: BackendIndex['endpoints'] = [];
  for (const endpoint of index.endpoints) {
    if (expired()) break;
    const eligible = !method || endpoint.method === method || endpoint.method === '*' ||
      index.framework === 'nestjs' && method === 'HEAD' && endpoint.method === 'GET';
    // A route a lazy registry entry adds exists only once a request the entry matches arrived (FastAPI).
    if (endpoint.lazy && !patternQuery && !endpoint.lazy.prefixes.some(prefix => path.startsWith(prefix)) &&
        !endpoint.lazy.suffixes.some(suffix => path.endsWith(suffix))) {
      if (starlette && eligible && matchStarlettePath(endpoint.rawPath, path)) dormant.push(endpoint);
      continue;
    }
    if (starlette) {
      if (matchStarlettePath(endpoint.rawPath, path)) {
        if (eligible) endpoints.push(endpoint);
        else if (!endpoint.shadow?.absent) wrongMethod = true;
      } else if (eligible && alternate && matchStarlettePath(endpoint.rawPath, alternate)) redirects.push(endpoint);
    } else if (gin) {
      if (eligible && matchGinPath(endpoint.path, ginTarget)) endpoints.push(endpoint);
    } else if (eligible && matchPath(endpoint.path, path, false, index.framework === 'nestjs')) endpoints.push(endpoint);
  }
  if (!endpoints.length && !wrongMethod) endpoints.push(...redirects);
  // FastAPI shadow endpoints (see BackendEndpoint.shadow) leave the candidates whenever a resolved one of the same app
  // matches; absent ones always do. Each candidate app (no launch target selects one) is decided on its own.
  const appOf = (endpoint: BackendIndex['endpoints'][number]) => endpoint.app ? `${endpoint.app.file}:${endpoint.app.line}` : '';
  const shadows = endpoints.filter(endpoint => endpoint.shadow);
  const answered = new Set(endpoints.filter(endpoint => !endpoint.shadow).map(appOf));
  endpoints.splice(0, endpoints.length, ...endpoints.filter(endpoint => !endpoint.shadow ||
    !endpoint.shadow.absent && !answered.has(appOf(endpoint))));
  if (gin && method) endpoints.sort((a, b) => compareGinPaths(a.path, b.path));
  // Gin: routes registered by different CLI commands live on engines of different processes. The preferred command
  // (the default one, or the only one named like a server command) answers; with no preference the answer is ambiguous.
  const commands = new Map(endpoints.flatMap(endpoint => endpoint.command ? [[endpoint.command.name, endpoint.command]] : []));
  let commandNote: string | undefined;
  let commandsAmbiguous = false;
  if (gin && commands.size > 1) {
    const preferred = [...commands.values()].filter(command => command.preferred);
    if (preferred.length === 1) {
      const kept = endpoints.filter(endpoint => !endpoint.command || endpoint.command.preferred);
      endpoints.splice(0, endpoints.length, ...kept);
      const name = preferred[0].name;
      commandNote = `routes of ${commands.size} CLI commands match; shown for ${name === '(default)' ? 'the default command' :
        `the server command "${name}"`} (${[...commands.keys()].filter(other => other !== name).sort().map(other => `"${other}"`).join(', ')} not shown)`;
    } else commandsAmbiguous = true;
  }
  const ranked = method && !patternQuery ? rankUnresolved(index, endpoints, appOf) : [];
  const exact = endpoints.filter(endpoint => gin ? endpoint.path === ginTarget : endpoint.path === path ||
    /[:{}\[\]]/.test(path) && matchPath(path, endpoint.path));
  const matches = method && exact.length ? exact : endpoints;
  // A path-only lookup can refer to different requests. A concrete HTTP
  // request uses registration order. Unknown paths may change the winner.
  // FastAPI without a launch target that selects the served app: each candidate app answers with its own first
  // match, so matches in different apps are different answers, never one picked by app order.
  const perApp = new Map<string, typeof endpoints[number]>();
  for (const endpoint of endpoints) {
    const key = endpoint.app && `${endpoint.app.file}:${endpoint.app.line}`;
    if (key && !perApp.has(key)) perApp.set(key, endpoint);
  }
  const apps = perApp.size > 1 ? [...perApp.values()] : undefined;
  const ambiguous = !!apps || commandsAmbiguous || matches.length > 1 && (!method || /[:{}\[\]]/.test(path) ||
    endpoints.some(endpoint => endpoint.path.includes('<?>')) ||
    gin && compareGinPaths(matches[0].path, matches[1].path) === 0);
  const endpoint = (ambiguous ? undefined : (method && !/[:{}\[\]]/.test(path) ? endpoints : matches)[0]);
  const head = index.framework === 'nestjs' && method === 'HEAD' && endpoint?.method === 'GET' ? endpoint.head : undefined;
  const chain = head?.chain ?? endpoint?.chain ?? [];
  // An issue with an empty endpoint list explains why a target may be missing; it is shown only when nothing matched.
  const issues = index.issues.filter(issue => !issue.endpoints || (endpoint ? issue.endpoints.includes(endpoint.id) ||
    !!head && issue.endpoints.includes(head.id) : !issue.endpoints.length));
  // A shadow that matches and comes earlier in the answering app's route order may take the request instead. When
  // nothing answers, a matching mount that is off at the default config explains why.
  const before = shadows.filter(other => !endpoints.includes(other) && (!endpoint ? !!other.shadow!.absent :
    other.id < endpoint.id && other.app?.file === endpoint.app?.file && other.app?.line === endpoint.app?.line));
  const issueRows = [...new Map([...issues, ...before.map(other => other.shadow!)].map(issue => [
    `${issue.reason} (${issue.file}:${issue.line})`, issue.file
  ])).entries()];
  // An issue is tied to the answer when it names the endpoint, is a shadow that may take the request, lies in a file of
  // the route's registration, handler or layers, or can add routes under a literal prefix of the route's path. Any other
  // issue (an unresolved registration elsewhere in the app) is folded first when the chain overflows the output cap.
  const routeFiles = new Set(endpoint ? [endpoint.site.file, endpoint.handler.file, endpoint.app?.file, endpoint.command?.site.file,
    ...chain.flatMap(id => [index.layers[id].file, index.layers[id].def?.[0]])] : []);
  const routeSegments = endpoint?.path.split('/').filter(Boolean) ?? [];
  const untied = new Map(issues.filter(issue => endpoint && !issue.endpoints && !routeFiles.has(issue.file) &&
    !(issue.prefix && issue.prefix.split('/').filter(Boolean).every((segment, position) => segment === routeSegments[position])))
    .map(issue => [`${issue.reason} (${issue.file}:${issue.line})`, issueKind(issue.reason)]));
  if (commandNote && endpoint?.command) issueRows.unshift([`${commandNote} (${endpoint.command.site.file}:${endpoint.command.site.line})`, endpoint.command.site.file]);
  // A non-canonical UUID segment matches only on some Starlette versions.
  if (starlette && index.endpoints.some(entry => [path, alternate].some(candidate =>
    candidate && starletteUuidDependent(entry.rawPath, candidate)))) {
    issueRows.unshift(['uuid path parameter matching depends on the Starlette version', '']);
  }
  // While some registrations are unresolved, a request only a catch-all matches most likely belongs to one of them.
  // An issue at an indexed route's own registration (an unresolved path segment) was already matched above.
  const registered = endpoint && (catchAll.test(endpoint.path) || catchAll.test(endpoint.rawPath)) ?
    new Set(index.endpoints.map(other => `${other.site.file}:${other.site.line}`)) : undefined;
  // The literal segments before the wildcard, `undefined` for a parameter or unresolved segment (it matches any).
  const segments = (value: string) => value.split('/').filter(Boolean).map(segment => /[<:*{(]/.test(segment) ? undefined : segment);
  const wildcard = endpoint?.rawPath.search(/\/(?:\*|\{\*|\{\w+:path\}|:?\w*\(\.\*\))/) ?? -1;
  const literals = registered && segments(endpoint!.rawPath.slice(0, Math.max(wildcard, 0)));
  const generic = index.framework === 'nestjs' || !literals?.some(Boolean);
  const overlaps = (issue: BackendIssue) => generic || addsRoutes.test(issue.reason) && (issue.prefix ?
    segments(issue.prefix).every((segment, position) => position >= literals!.length || !segment || !literals![position] || segment === literals![position]) :
    ginCall.test(issue.reason) ? !endpoint!.group : !!issue.endpoints?.includes(endpoint!.id));
  const gap = registered && index.issues.find(issue => (moduleGap.test(issue.reason) ||
    routerGap.test(issue.reason) && (issue.endpoints?.length === 0 || issue.endpoints?.includes(endpoint!.id))) &&
    !registered.has(`${issue.file}:${issue.line}`) && overlaps(issue));
  // A ranking that set aside routes matched through an unresolved path piece never makes the answer complete.
  // A route whose whole path is unresolved may be registered at any path, this one included.
  const sites = `(${ranked.slice(0, 3).map(other => `${other.site.file}:${other.site.line}`).join(', ')})`;
  const wholly = ranked.every(other => other.path.split('/').filter(Boolean).every(segment => segment === '<?>'));
  if (endpoint && ranked.length) issueRows.push([wholly ? `a route with an unresolved path may also answer ${sites}` :
    `chosen over ${ranked.length} route${ranked.length > 1 ? 's' : ''} matched through an unresolved path ${sites}`, ranked[0].site.file]);
  // Lazy entries register in the order of the first request each matches, not in registry order: a route of another
  // entry that matches this path (one this request loads too, or one an earlier request loaded) may come first.
  const entryOf = (other: BackendIndex['endpoints'][number]) => JSON.stringify([other.lazy!.prefixes, other.lazy!.suffixes]);
  const reordered = endpoint?.lazy ? [...endpoints, ...dormant].filter(other => other.lazy && entryOf(other) !== entryOf(endpoint) &&
    appOf(other) === appOf(endpoint)) : [];
  if (reordered.length) issueRows.push([`lazy registration order depends on request history (${reordered.slice(0, 3)
    .map(other => `${other.site.file}:${other.site.line}`).join(', ')})`, reordered[0].site.file]);
  // The footer names a tied issue first: it is what makes this answer partial.
  const first = Math.max(0, issueRows.findIndex(([reason]) => !untied.has(reason)));
  const partial = gap ? `handler unresolved: only a catch-all route matched while routes are unresolved (${gap.file}:${gap.line})` :
    endpoint ? issueRows.splice(first, 1)[0]?.[0] : undefined;
  const notes = [
    pinned(row(`# framework: ${index.framework}${index.version.value ? ' ' + index.version.value : ''} (${index.version.basis})`)),
    ...index.notes?.map(note => row(note)) ?? [],
    ...endpoint?.notes?.map(note => row(note)) ?? [],
    ...issueRows.map(([reason, file]): QueryRow => ({ ...row(`# partial: ${reason}`, ...file ? [file] : []),
      ...untied.has(reason) ? { unrelated: untied.get(reason) } : {} }))
  ];
  if (!endpoint) return { ambiguous, result: {
    rows: (method && apps || matches).map(match => row(`route ${match.site.file}:${match.site.line} ${label(match.method, match.path)}` +
      (commandsAmbiguous && match.command ? ` (command ${match.command.name === '(default)' ? 'default' : `"${match.command.name}"`})` :
        match.app ? ` (app ${match.app.file}:${match.app.line})` : ''),
    match.site.file)),
    notes, limit: 10
  } satisfies QueryResult };
  if (redirects.includes(endpoint)) notes.push(row(`# route accepts a trailing-slash redirect to ${alternate}`));
  const handler = endpoint.handler;
  if (gap) notes.unshift(pinned(row(`# fallback candidate: ${handler.file}:${handler.line} ${handler.name} (registered as catch-all ` +
    `${label(endpoint.method, endpoint.path)} at ${endpoint.site.file}:${endpoint.site.line}; unresolved routes may match first)`, handler.file)));
  else notes.unshift(pinned(row(`# route: ${endpoint.site.file}:${endpoint.site.line} ${label(endpoint.method, endpoint.path)}`, endpoint.site.file)));
  // Without a handler, only app-wide layers every indexed route carries are attributed to the request.
  const shown = gap ? chain.filter(id => index.layers[id].scope === 'app' && index.endpoints.every(other => other.chain.includes(id))) : chain;
  const rows = shown.map((id, position): QueryRow => {
    const layer = index.layers[id];
    const definition = layer.def ? `def ${layer.def.join(':')}` : '';
    const evidence = [layer.scope, ...layer.via ?? [], definition].filter(Boolean).join('; ');
    return { ...row(`${position + 1} ${layer.file}:${layer.line} ${layer.kind} ${layer.name}${layer.call ?? ''} [${evidence}]${layer.flags?.map(flag => ` [${flag}]`).join('') ?? ''}`,
      layer.file, ...layer.def ? [layer.def[0]] : []), ordinal: position + 1 };
  });
  foldParameters(index, shown, rows);
  if (!gap) rows.push(pinned(row(`handler ${handler.file}:${handler.line} ${handler.name}${endpoint.flags?.includes('cond') ? ' [cond]' : ''}`, handler.file)));
  return { result: {
    rows, notes, title: label(method ?? endpoint.method, gap ? path : endpoint.path), ...gap ? {} : { targets: [handler.file] }, unit: 'layers',
    count: `${shown.length} layers, ${new Set(rows.flatMap(entry => entry.files)).size} files`,
    partial,
    scope: 'indexed backend chains'
  } satisfies QueryResult };
}

// An issue's kind for counting folded notes: its reason with names, paths and values masked.
const issueKind = (reason: string) => reason.split(' ').map(word => /[^\w-]|\d/.test(word) ? '...' : word).join(' ')
  .replace(/\.\.\.(?: \.\.\.)+/g, '...');

// Consecutive layers that are parameters of one dependency reached through another layer (`via a > b.param`) share a
// fold group: when the chain overflows the output cap they are shown as one summary row under their parent. The
// endpoint's own parameters (`via handler.param`) are layers of their own and never fold.
function foldParameters(index: BackendIndex, ids: number[], rows: QueryRow[]) {
  const parentOf = (id: number) => {
    const layer = index.layers[id];
    const trail = layer.scope === 'param' ? layer.via?.find(entry => entry.startsWith('via '))?.slice(4) : undefined;
    const dot = trail?.lastIndexOf('.') ?? -1;
    return trail?.includes(' > ') && dot > trail.lastIndexOf(' > ') ? { path: trail.slice(0, dot), param: trail.slice(dot + 1) } : undefined;
  };
  for (let start = 0; start < ids.length;) {
    const parent = parentOf(ids[start]);
    const kind = index.layers[ids[start]].kind;
    let end = start + 1;
    while (parent && end < ids.length && index.layers[ids[end]].kind === kind && parentOf(ids[end])?.path === parent.path) end++;
    if (parent && end - start > 1) {
      const layers = ids.slice(start, end).map(id => index.layers[id]);
      const names = [...new Set(layers.map(layer => layer.name))];
      const owner = parent.path.slice(parent.path.lastIndexOf(' > ') + 3);
      const what = names.every(name => securityScheme.test(name)) ? 'security schemes' : 'params';
      const flags = [...new Set(layers.flatMap(layer => layer.flags ?? []))];
      const summary = `${start + 1}-${end} ${layers[0].file}:${layers[0].line} ${kind} ${names.join(', ')} x${end - start} ` +
        `(${what} of ${owner}: ${ids.slice(start, end).map(id => parentOf(id)!.param).join(', ')}) [param; via ${parent.path}]` +
        flags.map(flag => ` [${flag}]`).join('');
      for (const entry of rows.slice(start, end)) entry.fold = { group: `${start}`, summary };
    }
    start = end;
  }
}

// Candidates of a concrete request that matched through an unresolved path piece (`<?>`) are ranked before the
// framework's own order applies, and removed from `endpoints` (returned) when they lose:
// - a route whose segments are all unresolved or parameters loses to any candidate with a literal segment (on any
//   server instance: a literal match is never displaced by another instance's route);
// - on one instance (FastAPI app, Gin engine), a fully literal route beats every route matched through `<?>`;
// - routes of one instance under the same unresolved prefix (same text up to the `<?>`, same unresolved-path issue
//   sites) share one prefix value. Routes with as many segments after it compete as the framework orders them (Gin by
//   specificity, Starlette and Express by registration); across lengths the one with the most literal segments wins.
//   Ties, and routes under different unknown prefixes, stay ambiguous.
function rankUnresolved(index: BackendIndex, endpoints: BackendIndex['endpoints'], appOf: (endpoint: BackendIndex['endpoints'][number]) => string) {
  type Endpoint = typeof endpoints[number];
  const unknown = (endpoint: Endpoint) => endpoint.path.includes('<?>');
  if (endpoints.length < 2 || !endpoints.some(unknown)) return [];
  const segments = (endpoint: Endpoint) => endpoint.path.split('/').filter(Boolean);
  const literals = (endpoint: Endpoint) => segments(endpoint).filter(segment => !/[<:*{(]/.test(segment)).length;
  const anyLiteral = endpoints.some(literals);
  const literalApps = new Set(endpoints.filter(endpoint => literals(endpoint) === segments(endpoint).length).map(appOf));
  let kept = endpoints.filter(endpoint => !unknown(endpoint) || (!anyLiteral || literals(endpoint) > 0) && !literalApps.has(appOf(endpoint)));
  const pending = kept.filter(unknown);
  if (pending.length > 1) {
    const ids = new Set(pending.map(endpoint => endpoint.id));
    const sites = new Map(pending.map(endpoint => [endpoint.id, [] as string[]]));
    for (const issue of index.issues) {
      if (!/\b(?:prefix|path)\b.*unresolved/.test(issue.reason)) continue;
      for (const id of issue.endpoints ?? []) if (ids.has(id)) sites.get(id)!.push(`${issue.file}:${issue.line}`);
    }
    const groups = new Map<string, Endpoint[]>();
    for (const endpoint of pending) {
      const key = `${appOf(endpoint)}|${endpoint.path.slice(0, endpoint.path.lastIndexOf('<?>'))}|${sites.get(endpoint.id)!.sort().join()}`;
      groups.set(key, [...groups.get(key) ?? [], endpoint]);
    }
    const after = (endpoint: Endpoint) => endpoint.path.slice(endpoint.path.lastIndexOf('<?>')).split('/').length;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      // Gin candidates are already in specificity order; the others in registration order.
      const first = new Map<number, Endpoint>();
      for (const endpoint of group) if (!first.has(after(endpoint))) first.set(after(endpoint), endpoint);
      const best = Math.max(...[...first.values()].map(literals));
      const winners = [...first.values()].filter(endpoint => literals(endpoint) === best);
      const tie = index.framework === 'gin' && group.some(other => other !== winners[0] && after(other) === after(winners[0]) &&
        compareGinPaths(other.path, winners[0].path) === 0);
      if (winners.length === 1 && !tie) kept = kept.filter(endpoint => !group.includes(endpoint) || endpoint === winners[0]);
    }
  }
  const dropped = endpoints.filter(endpoint => !kept.includes(endpoint));
  endpoints.splice(0, endpoints.length, ...kept);
  return dropped;
}

export function backendSearch(index: BackendIndex, target: string, expired: () => boolean) {
  const rows: QueryRow[] = [];
  for (const endpoint of index.endpoints) {
    if (expired()) break;
    const name = label(endpoint.method, endpoint.path);
    if (name.toLowerCase().includes(target.toLowerCase())) {
      rows.push(row(`route ${endpoint.site.file}:${endpoint.site.line} ${name}`, endpoint.site.file));
    }
  }
  return rows;
}

export function backendImpact(index: BackendIndex, target: string, expired: () => boolean) {
  const rows: QueryRow[] = [];
  const name = target.split('#').at(-1);
  for (const endpoint of index.endpoints) {
    if (expired()) break;
    endpoint.chain.forEach((id, position) => {
      const layer = index.layers[id];
      if ((layer.name === name || index.framework === 'gin' && layer.name.split('.').at(-1) === name) && (!target.includes('#') || layer.def?.[0] === target.split('#')[0])) {
        rows.push(row(`route ${label(endpoint.method, endpoint.path)} wrapper ${position + 1}/${endpoint.chain.length} at ${layer.file}:${layer.line}`,
          layer.file, endpoint.site.file));
      }
    });
  }
  return rows;
}
