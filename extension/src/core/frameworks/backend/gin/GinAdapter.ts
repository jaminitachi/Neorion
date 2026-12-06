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
    if (parts.some(part => part.startsWith('*'))) {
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
    const wild = parts.some(part => part.startsWith('*'));
    const candidates = wild ? [...order.keys()] : catchAll.slice();
    if (!wild) matching(trie, parts, 0, candidates);
    const ids = [...new Set(candidates)].sort((a, b) => order.get(a)! - order.get(b)!).filter(other => (other.method === absent.method ||
      other.method === '*' || absent.method === '*') && overlap(other.path, absent.path)).map(other => other.id);
    if (ids.length) backend.issues.push({ file: absent.shadow!.file, line: absent.shadow!.line, reason: absent.shadow!.reason, endpoints: ids });
  }
  const failed = !anchored ? 'Gin call graph analysis failed: every call followed' :
    !forward ? 'Gin forward search failed: only calls that may reach Gin followed' : undefined;
  if (failed) backend.issues.unshift({ file: 'go.mod', line: 1, reason: failed });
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
