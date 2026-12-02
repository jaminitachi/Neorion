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
    new GroupFlow(packages, backend).run();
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
