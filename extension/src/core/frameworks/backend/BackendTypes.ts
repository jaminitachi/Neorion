import type { BackendFramework } from '../BackendProbe';

export type Site = { file: string; line: number };
export type BackendLayer = Site & {
  kind: 'middleware' | 'engine-middleware' | 'group-middleware' | 'route-middleware' | 'guard' | 'interceptor' | 'pipe' | 'dependency';
  name: string;
  call?: string;
  def?: [string, number];
  scope: 'app' | 'module' | 'group' | 'controller' | 'method' | 'router' | 'route' | 'param';
  via?: string[];
  flags?: ('cond' | 'yield' | 'possible')[];
};
export type BackendEndpoint = {
  id: number;
  method: string;
  path: string;
  rawPath: string;
  handler: Site & { name: string };
  site: Site;
  chain: number[];
  notes?: string[];
  flags?: ('cond')[];
};
export type BackendIssue = Site & { reason: string; endpoints?: number[] };
export type BackendIndex = {
  framework: BackendFramework;
  revision: number;
  version: { value?: string; basis: 'lockfile' | 'ancestor lockfile' | 'installed' | 'manifest-range' | 'unknown'; verified: boolean };
  dependencies?: string;
  // Installed package files (relative to the root) whose content decided the analysis.
  packageInputs?: string[];
  layers: BackendLayer[];
  endpoints: BackendEndpoint[];
  issues: BackendIssue[];
  notes?: string[];
};
