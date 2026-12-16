import type { BackendFramework } from '../BackendProbe';

export type Site = { file: string; line: number };
export type BackendLayer = Site & {
  kind: 'middleware' | 'engine-middleware' | 'group-middleware' | 'route-middleware' | 'guard' | 'interceptor' | 'pipe' | 'dependency';
  name: string;
  call?: string;
  def?: [string, number];
  scope: 'app' | 'module' | 'group' | 'controller' | 'method' | 'router' | 'route' | 'param';
  via?: string[];
  flags?: ('cond' | 'yield' | 'possible' | 'unordered')[];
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
  // FastAPI: the application serving this endpoint, when several are candidates (no launch target selects one).
  // Gin: the engine (its gin.New() or gin.Default() site), when routes of several engines are indexed.
  app?: Site;
  // Gin: the CLI command whose hooks registered this endpoint, when several commands may register routes. `preferred`
  // marks the default command (a runnable root) or the only one named like a server command.
  command?: { name: string; site: Site; preferred?: boolean };
  // FastAPI: reached through a mount whose path is not fully resolved, or that is off at the default config (absent).
  // Such an endpoint never answers a request a resolved route matches, and an absent one answers none; when it matches
  // and comes earlier in its app's route order, `reason` is a partial of the answer.
  shadow?: Site & { reason: string; absent?: boolean };
  // Gin: the path of the group a catch-all route was registered on, when not the engine root.
  group?: string;
  // Nest: the chain for a HEAD request to a GET handler, when it differs.
  // Issues for that request list `head.id` in their endpoints.
  head?: { id: number; chain: number[] };
  // FastAPI: registered lazily by a registry entry on the first request whose path starts with one of `prefixes` or
  // ends with one of `suffixes`; for any other request the route does not exist.
  lazy?: { prefixes: string[]; suffixes: string[] };
};
// `prefix`: the literal path prefix under which an unresolved registration can add routes, when known.
export type BackendIssue = Site & { reason: string; endpoints?: number[]; prefix?: string };
export type BackendIndex = {
  framework: BackendFramework;
  revision: number;
  version: { value?: string; basis: 'lockfile' | 'ancestor lockfile' | 'installed' | 'manifest-range' | 'unknown'; verified: boolean; profile?: string };
  dependencies?: string;
  // Installed package files (relative to the root) whose content decided the analysis.
  packageInputs?: string[];
  layers: BackendLayer[];
  endpoints: BackendEndpoint[];
  issues: BackendIssue[];
  notes?: string[];
  // FastAPI: routes the framework adds itself (built-in docs), not indexed as endpoints. A request they may answer
  // is reported partial with `reason`.
  builtins?: (Site & { rawPath: string; methods: string[]; reason: string })[];
};
