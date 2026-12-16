import { BACKEND_INDEX_REVISION } from '../../../../mcp/Index';
import { ginModule, ginRequirement, readPythonManifest } from '../../BackendProbe';
import type { BackendIndex } from '../BackendTypes';
import { loadParser } from '../treesitter/Load';
import { GoPackages } from './GoPackages';
import { merge } from './GinMerge';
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
// the forward search from main that follows every call (legacy mode). Both run, and the forward answer is the reference
// (GinMerge): at each registration site (method and file:line) the forward search reached, the anchored routes are used
// only when they are exactly the forward ones there, with every forward partial; otherwise the forward routes stand,
// partial when the anchored search saw the site differently. Partials not tied to a route are dropped only when every
// site agrees. Sites only the anchored search reached are kept, partial, only where the forward search left them
// unresolved or stopped at its budget. Past its own budget the anchored answer is not used.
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
  // Static-file routes either pass saw (see GroupFlow): any of them may answer a request.
  const builtins = new Map([...anchored?.builtins ?? [], ...forward?.builtins ?? []].map(entry => [`${entry.file}:${entry.line}:${entry.rawPath}`, entry]));
  if (builtins.size) backend.builtins = [...builtins.values()];
  // The engine of each route is kept only when routes of several engines are indexed.
  if (new Set(result.endpoints.map(endpoint => endpoint.app && `${endpoint.app.file}:${endpoint.app.line}`)).size < 2) {
    for (const endpoint of result.endpoints) delete endpoint.app;
  }
  // A route absent at the default settings (a shadow, see GroupFlow) never answers, whatever the registration order: every
  // route a request to it could reach names the assumption.
  // Routes go into a trie of path segments (':' for a parameter); catch-all routes are always compared.
  const absents = result.endpoints.filter(endpoint => endpoint.shadow?.absent);
  type Route = typeof result.endpoints[number];
  type Trie = { next: Map<string, Trie>; routes: Route[] };
  const trie: Trie = { next: new Map(), routes: [] };
  const catchAll: Route[] = [];
  const order = new Map<Route, number>();
  for (const route of absents.length ? result.endpoints.filter(endpoint => !endpoint.shadow) : []) {
    order.set(route, order.size);
    const parts = route.path.split('/');
    if (parts.some(part => part.startsWith('*')) || midParam(route.path)) {
      catchAll.push(route);
      continue;
    }
    let node = trie;
    for (const part of parts) {
      const key = part.startsWith(':') ? ':' : part;
      let child = node.next.get(key);
      if (!child) node.next.set(key, child = { next: new Map(), routes: [] });
      node = child;
    }
    node.routes.push(route);
  }
  const matching = (node: Trie, parts: string[], index: number, found: Route[]) => {
    if (index === parts.length) {
      for (const route of node.routes) found.push(route);
      return;
    }
    const part = parts[index];
    const children = part.startsWith(':') ? [...node.next.values()] : [node.next.get(part), node.next.get(':')];
    for (const child of children) if (child) matching(child, parts, index + 1, found);
  };
  for (const absent of absents) {
    const parts = absent.path.split('/');
    // An unresolved piece (`<?>`) may be any text, slashes included: every route is compared, the piece matching anything.
    const unresolved = absent.path.includes('<?>');
    const wild = unresolved || parts.some(part => part.startsWith('*')) || midParam(absent.path);
    const candidates = wild ? [...order.keys()] : catchAll.slice();
    if (!wild) matching(trie, parts, 0, candidates);
    const ids = [...new Set(candidates)].sort((a, b) => order.get(a)! - order.get(b)!).filter(other => (other.method === absent.method ||
      other.method === '*' || absent.method === '*') && (midParam(other.path) || midParam(absent.path) ||
      (unresolved ? looseOverlap(other.path, absent.path) : overlap(other.path, absent.path))))
      .map(other => other.id);
    if (ids.length) backend.issues.push({ file: absent.shadow!.file, line: absent.shadow!.line, reason: absent.shadow!.reason, endpoints: ids });
  }
  const failed = !anchored ? 'Gin call graph analysis failed: every call followed' :
    !forward ? 'Gin forward search failed: only calls that may reach Gin followed' : undefined;
  if (failed) backend.issues.unshift({ file: 'go.mod', line: 1, reason: failed });
}

// A parameter or catch-all after a literal prefix inside one segment (`/v:version`): Gin matches it as a parameter. It is
// compared with every route and assumed to overlap (an over-approximation that only adds partials).
function midParam(path: string) {
  return path.split('/').some(part => /.[:*]/.test(part));
}

// Whether some request path may match both Gin patterns when an unresolved piece (`<?>`) stands for any text, slashes
// included. A parameter stands for any text without a slash (empty too: an over-approximation), a catch-all for any text.
function looseOverlap(left: string, right: string) {
  // Each pattern as tokens: a character, '/' or a class: 1 = any text without '/', 2 = any text.
  const tokens = (path: string) => {
    const result: (string | 1 | 2)[] = [];
    for (const part of path.split(/(<\?>)/)) {
      if (part === '<?>') {
        result.push(2);
        continue;
      }
      part.split('/').forEach((segment, index) => {
        if (index) result.push('/');
        if (segment.startsWith('*')) result.push(2);
        else if (segment.startsWith(':')) result.push(1);
        else result.push(...segment);
      });
    }
    return result;
  };
  // `/<?>` may be empty: the class produces the slash itself.
  const a = tokens(left.replace(/\/<\?>/g, '<?>')), b = tokens(right.replace(/\/<\?>/g, '<?>'));
  const admits = (token: 1 | 2, char: string) => token === 2 || char !== '/';
  const seen = new Set<number>();
  // Whether a[i..] and b[j..] match a common text (classes skip or consume one character at a time).
  const meet = (i: number, j: number): boolean => {
    const key = i * (b.length + 1) + j;
    if (seen.has(key)) return false;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    const x = a[i], y = b[j];
    if (typeof x === 'number' && meet(i + 1, j)) return true;
    if (typeof y === 'number' && meet(i, j + 1)) return true;
    if (x === undefined || y === undefined) return false;
    if (typeof x === 'string' && typeof y === 'string') return x === y && meet(i + 1, j + 1);
    if (typeof x === 'number' && typeof y === 'string') return admits(x, y) && meet(i, j + 1);
    if (typeof x === 'string' && typeof y === 'number') return admits(y, x) && meet(i + 1, j);
    return false;
  };
  return meet(0, 0);
}

// Whether some request path matches both Gin patterns.
function overlap(left: string, right: string) {
  const a = left.split('/'), b = right.split('/');
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    if (a[index]?.startsWith('*') || b[index]?.startsWith('*')) return true;
    if (a[index] === undefined || b[index] === undefined) return false;
    if (a[index] !== b[index] && !a[index].startsWith(':') && !b[index].startsWith(':')) return false;
  }
  return true;
}
