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
  const failed = !anchored ? 'Gin call graph analysis failed: every call followed' :
    !forward ? 'Gin forward search failed: only calls that may reach Gin followed' : undefined;
  if (failed) backend.issues.unshift({ file: 'go.mod', line: 1, reason: failed });
}
