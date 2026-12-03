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
// the forward search from main that follows every call (legacy mode). Both run. The anchored answer stands alone when it
// has every route the forward search found, with the same chain and handler, and the forward search resolved no Gin
// receiver or engine the anchored search left unresolved. Otherwise the answers are merged:
// - routes found by both keep the anchored answer when it is the same; when the chains or handlers differ, the forward
//   one (it follows every call) is kept and the route is partial;
// - a registration site (method and file:line) both searches reached with different paths keeps only the forward routes
//   there, each partial: the anchored path alone is never complete when the forward search saw the site differently;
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
