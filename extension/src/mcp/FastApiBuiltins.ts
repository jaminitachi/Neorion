import type { QueryResult } from './Graph';
import type { BackendIndex } from '../core/frameworks/backend/BackendTypes';
import { matchStarlettePath } from '../core/frameworks/backend/PathMatch';

// A route FastAPI adds itself (built-in docs, see FastApiAdapter docsPaths) may answer a concrete request before or
// instead of the indexed endpoint: the answer becomes partial on it. The trailer names it; an earlier trailer moves
// to the notes.
export function fastApiBuiltins(index: BackendIndex, target: string, result: QueryResult) {
  if (index.framework !== 'fastapi' || !index.builtins?.length) return;
  const request = /^(\w+)\s+(\/.*)$/.exec(target);
  const method = request?.[1].toUpperCase();
  const path = request?.[2] ?? target;
  if (/(?:^|\/):\w+|[{}\[\]]/.test(path)) return;
  const alternate = path.length > 1 && (path.endsWith('/') ? path.slice(0, -1) : path + '/');
  const builtin = index.builtins.find(entry => (!method || entry.methods.includes(method)) &&
    [path, alternate].some(candidate => candidate && matchStarlettePath(entry.rawPath, candidate)));
  if (!builtin) return;
  const reason = `${builtin.reason} (${builtin.file}:${builtin.line})`;
  const notes = result.notes ??= [];
  if (!result.targets) notes.push({ text: `# partial: ${reason}`, files: [builtin.file] });
  else {
    if (result.partial) notes.push({ text: `# partial: ${result.partial}`, files: [] });
    result.partial = reason;
  }
}
