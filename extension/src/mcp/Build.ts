import { spawn } from 'node:child_process';
import type { Stats } from 'node:fs';
import { lstat, mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { workspaceCache } from '../core/WorkspaceCache';
import { formatProjectCandidates, projectAppsLabel, type ProjectSelection } from '../core/FindProject';
import { BACKEND_INDEX_REVISION, GRAPH_INDEX_REVISION, INDEX_PATH, INDEX_SCHEMA, QUERY_INDEX_REVISION, ROUTER_INDEX_REVISION, VERSION, WRAPPER_INDEX_REVISION, type QueryIndex } from './Index';
import { backendDependencySnapshot, projectSnapshot, routerDependencySnapshot, workspaceInputsHash, workspaceSourcesHash } from '../core/ProjectSnapshot';
import type { QueryAnswer } from './Query';
import { checkApps, footer, isFooterComplete, withoutComplete } from './Checker';

type BuildResult = { error?: string; building?: boolean };
const builds = new Map<string, Promise<BuildResult>>();
const enabled = () => process.env.NEORION_AUTOBUILD !== '0';
const firstLine = (message: string) => message.split(/\r?\n/, 1)[0];

type BuildInputs = Pick<QueryIndex, 'projectSnapshot' | 'pagesWorkspaceInputs' | 'workspaceSources'> & {
  backend?: Pick<NonNullable<QueryIndex['backend']>, 'framework' | 'revision' | 'dependencies' | 'packageInputs'>;
  router?: Pick<NonNullable<QueryIndex['router']>, 'revision' | 'dependencies'>;
};
let lastIndex: { path: string; signature: string; inputs: BuildInputs } | undefined;

function indexSignature(stat: Stats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

async function buildInputs(path: string): Promise<BuildInputs | undefined> {
  try {
    const file = await stat(path);
    if (!file.isFile()) return;
    const signature = indexSignature(file);
    if (lastIndex?.path === path && lastIndex.signature === signature) return lastIndex.inputs;

    const handle = await open(path, 'r');
    let index: QueryIndex;
    let readSignature: string;
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) return;
      readSignature = indexSignature(opened);
      index = JSON.parse(await handle.readFile('utf8'));
    } finally {
      await handle.close();
    }
    if (index?.schema !== INDEX_SCHEMA || index.generator !== VERSION || !index.files) return;
    if (index.wrapperRevision !== WRAPPER_INDEX_REVISION || !Array.isArray(index.serverActions)) return;
    if (index.queryRevision !== QUERY_INDEX_REVISION || index.graphRevision !== GRAPH_INDEX_REVISION) return;
    if (typeof index.packedDetailFacts !== 'string' &&
        (!Array.isArray(index.detailFacts?.requests) || !Array.isArray(index.detailFacts.untracedStateOwners))) return;
    const { projectSnapshot, pagesWorkspaceInputs, workspaceSources, router, backend } = index;
    const inputs = { projectSnapshot, pagesWorkspaceInputs, workspaceSources,
      backend: backend && { framework: backend.framework, revision: backend.revision, dependencies: backend.dependencies,
        packageInputs: backend.packageInputs },
      router: router && { revision: router.revision, dependencies: router.dependencies } };
    lastIndex = { path, signature: readSignature, inputs };
    return inputs;
  } catch {
    return undefined;
  }
}

async function fresh(root: string, indexPath: string) {
  const index = await buildInputs(indexPath);
  if (!index) return false;
  if (index.router && (index.router.revision !== ROUTER_INDEX_REVISION ||
    index.router.dependencies !== routerDependencySnapshot(root))) return false;
  if (index.backend && (index.backend.revision !== BACKEND_INDEX_REVISION ||
    index.backend.dependencies !== backendDependencySnapshot(root, index.backend.framework, index.backend.packageInputs))) return false;
  const inputs = index.pagesWorkspaceInputs;
  if (inputs && (!inputs.hash || inputs.hash !== workspaceInputsHash(root, inputs.offset, inputs.files))) return false;
  if (index.workspaceSources && index.workspaceSources.hash !== workspaceSourcesHash(root, index.workspaceSources)) return false;
  return typeof index.projectSnapshot === 'string' && index.projectSnapshot === projectSnapshot(root, index.backend?.framework);
}

function liveOwner(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function build(root: string) {
  const cache = workspaceCache(root);
  const index = join(cache, INDEX_PATH);
  const lock = join(dirname(index), 'build.lock');
  if (await fresh(root, index)) return;
  for (const directory of [cache, dirname(index)]) {
    await mkdir(directory, { recursive: true });
    if (!(await lstat(directory)).isDirectory()) throw new Error(`Invalid graph cache directory: ${directory}`);
  }

  while (true) {
    const handle = await open(lock, 'wx', 0o600).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (handle) {
      try {
        await handle.writeFile(String(process.pid));
        if (!await fresh(root, index)) {
          await runGenerator(root);
          if (!await fresh(root, index)) throw new Error('Project changed during the build. Retry the query');
        }
      } finally {
        await handle.close();
        await unlink(lock);
      }
      return;
    }

    try {
      const entry = await lstat(lock);
      if (!entry.isFile()) throw new Error(`Invalid graph build lock: ${lock}`);
      const pid = Number(await readFile(lock, 'utf8'));
      // The creator may still be writing its PID.
      if ((!pid && Date.now() - entry.mtimeMs < 1000) || liveOwner(pid)) {
        await delay(100);
        continue;
      }
      const current = await lstat(lock);
      if (entry.ino === current.ino && entry.mtimeMs === current.mtimeMs) await unlink(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (await fresh(root, index)) return;
  }
}

function runGenerator(root: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [join(__dirname, 'graph.cjs'), '--build-project', root], {
      stdio: ['ignore', 'ignore', 'pipe']
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(0, 4096); });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(firstLine(stderr.trim()) || `Graph generator exited with ${signal ?? code}`));
    });
  });
}

export function ensureFresh(root: string): Promise<BuildResult> {
  if (!enabled()) return Promise.resolve<BuildResult>({});
  const previous = builds.get(root);
  if (previous) return previous;

  const pending = build(root).then(
    () => ({}),
    (error: Error) => ({ error: `Graph build failed: ${firstLine(error.message)}.` })
  ).finally(() => { builds.delete(root); });
  builds.set(root, pending);
  return pending;
}

export async function waitForBuild(root: string, pending: Promise<BuildResult>): Promise<BuildResult> {
  const ms = Number(process.env.NEORION_BUILD_WAIT_MS ?? 45_000);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([pending, new Promise<BuildResult>(resolve => {
      timer = setTimeout(() => resolve({ building: true, error: `Building graph for ${root} (large project). Ask again in ~30s.` }),
        Number.isFinite(ms) && ms >= 0 ? ms : 45_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export function projectLabel(root: string) {
  return basename(root).replace(/[\r\n]/g, ' ');
}

export function projectRootNotice({ directory, guessCandidates, searchLimited, developmentPackages, apps }: ProjectSelection, requested: string) {
  if (!guessCandidates) return '';
  const candidates = guessCandidates.length > 1 ? ` Candidates: ${formatProjectCandidates(guessCandidates)}.` : '';
  const development = developmentPackages ? ` Found ${developmentPackages} other package${developmentPackages === 1 ? '' : 's'} with only a development dependency on Next.` : '';
  const appHint = apps?.some(app => app.directory !== directory)
    ? ` ${projectAppsLabel(apps)}: ${apps.map(app => JSON.stringify(app.id)).join(', ')}. Use --app <name> to select one.` : '';
  const limitNote = searchLimited ? ' The directory scan reached its limit.' : '';
  const confirmation = directory === requested
    ? 'Use --root . from the selected directory with query or mcp to confirm it.'
    : 'Run from the chosen directory or use --root <dir> with query or mcp.';
  return `\n# partial: project root guessed\n# hint: Selected ${JSON.stringify(directory)}.${candidates}${development}${limitNote} ${confirmation}${appHint}`;
}

export function projectText(selection: ProjectSelection, requested: string, text: string) {
  const notice = projectRootNotice(selection, requested);
  const result = notice ? withoutComplete(text) : text;
  return `Project: ${selection.directory.replace(/[\r\n]/g, ' ')}${notice}\n${result}`;
}

export function appList(selection: ProjectSelection) {
  const apps = selection.apps!;
  return ['# ' + projectAppsLabel(apps), ...apps.map(app => `  ${JSON.stringify(app.id)} (${JSON.stringify(app.name)})`),
    selection.searchLimited ? '# partial: directory scan limit reached' : '# partial: apps not indexed together',
    '# hint: Use --app <name> on the CLI or set app in the MCP query.'].join('\n');
}

// The checker decides the combined footer (checkApps); this only labels each app's lines.
export function appQueryText(results: (QueryAnswer & { app: string; error?: boolean })[], options: { pending?: boolean } = {}) {
  const { coverage, absent } = checkApps({ answers: results, pending: !!options.pending });
  const sections = results.map(({ app, text }, position) => {
    const label = '[' + JSON.stringify(app) + ']';
    const heading = `App: ${JSON.stringify(app)}\n`;
    if (absent[position]) return heading + label + ' # not present in this app';
    const lines = text.trimEnd().split('\n');
    // An app's own complete footer is replaced by the combined one.
    if (isFooterComplete(lines.at(-1)!)) lines.pop();
    return heading + lines.flatMap(line => line.startsWith('# partial:') ? ['# partial: ' + label + line.slice('# partial:'.length)] :
      line ? [label + ' ' + line] : []).join('\n');
  });
  return sections.join('\n\n') + '\n' + footer(coverage);
}
