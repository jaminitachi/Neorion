// The trusted checker: the only code that may print `# complete:`.
// A backend `wrappers` answer is complete only when every row it prints is re-proven against the indexed source
// (see `ChainWitness.check`), and only if the query found no other reason to call it partial. The checker never turns a
// partial answer into a complete one. Other tools keep their own coverage decision (the `unchecked` allowlist).
import type { BackendEndpoint, BackendIndex, BackendLayer, Site } from '../core/frameworks/backend/BackendTypes';
import { compareGinPaths, matchGinPath, matchPath, matchStarlettePath, starletteUuidDependent } from '../core/frameworks/backend/PathMatch';

const COMPLETE = '# complete: ';
const PARTIAL = '# partial: ';
const MINT: unique symbol = Symbol('checker');

// Proof that the checker approved an answer. Only this module holds `MINT`, so no other code can construct one.
export class Certificate {
  readonly #brand = true;
  constructor(key: typeof MINT, readonly scope: string) {
    if (key !== MINT || !this.#brand) throw new Error('A Certificate is minted only by the checker');
  }
}
export type Coverage = { kind: 'partial'; reason: string } | { kind: 'complete'; certificate: Certificate };
const partial = (reason: string): Coverage => ({ kind: 'partial', reason });
const complete = (scope: string): Coverage => ({ kind: 'complete', certificate: new Certificate(MINT, scope) });

export function footer(coverage: Coverage) {
  return coverage.kind === 'complete' ? COMPLETE + coverage.certificate.scope : PARTIAL + coverage.reason;
}

// A footer line that `footer` wrote for a complete answer.
export const isFooterComplete = (line: string) => line.startsWith(COMPLETE);

// A project root that was guessed never stays complete.
export function withoutComplete(text: string) {
  const end = text.lastIndexOf('\n');
  return end >= 0 && text.startsWith(COMPLETE, end + 1) ? text.slice(0, end) : text;
}

// What `backendWrappers` answered: the endpoint and the layer ids it printed, in order.
export type ChainSubject = {
  index: BackendIndex;
  endpoint: BackendEndpoint;
  head?: NonNullable<BackendEndpoint['head']>;
  shown: readonly number[];
};
export type Source = { lines: readonly string[]; sha1: string };
export type ReadSource = (file: string) => Source | undefined;
type Expected = { route: string; rows: readonly string[]; handler: string };

// The file-reading half of the check, done once per query. Opaque: only `check` creates one.
export class ChainWitness {
  readonly #brand = true;
  private constructor(readonly verdict: { ok: true; expected: Expected } | { ok: false; reason: string }) {}
  static check(input: {
    subject: ChainSubject; request: string; files: Readonly<Record<string, { sha1: string }>>; read: ReadSource; expired: () => boolean;
  }): ChainWitness {
    const failure = new Chain(input).failure();
    return new ChainWitness(typeof failure === 'string' ? { ok: false, reason: failure } : { ok: true, expected: failure.expected });
  }
  static is(value: unknown): value is ChainWitness {
    return value instanceof ChainWitness && value.#brand;
  }
}

// Tools whose `# complete` is not re-checked in this phase. Backend `wrappers` is never in it.
const unchecked: ReadonlySet<string> = new Set(['who_renders', 'rename_impact', 'api_consumers', 'search', 'impact', 'callees',
  'path', 'changes', 'facts', 'wrappers']);

export function certify(input: {
  tool: string; scope: string; legacy: string | undefined; backendWrappers: boolean; witness: ChainWitness | undefined; body: string;
}): Coverage {
  if (input.legacy) return partial(input.legacy);
  if (!input.backendWrappers) return unchecked.has(input.tool) ? complete(input.scope) : partial(`checker: no checker for ${input.tool}`);
  if (!input.witness || !ChainWitness.is(input.witness)) return partial('checker: chain not checked');
  const { verdict } = input.witness;
  if (!verdict.ok) return partial(`checker: ${verdict.reason}`);
  const printed = printedMismatch(verdict.expected, input.body);
  return printed ? partial(`checker: ${printed}`) : complete(input.scope);
}

// The printed answer must show exactly the checked route, rows 1..n of the checked chain in order, and its handler.
function printedMismatch(expected: Expected, body: string) {
  const lines = body.split('\n');
  if (lines.some(line => line.startsWith(PARTIAL) || line.startsWith('# more:'))) return 'answer carries a partial note';
  const routes = lines.filter(line => line.startsWith('# route: '));
  if (routes.length !== 1 || routes[0] !== expected.route) return 'printed route differs from the checked route';
  const handlers = lines.filter(line => line.startsWith('handler '));
  if (handlers.length !== 1 || handlers[0] !== expected.handler) return 'printed handler differs from the checked handler';
  const rows = lines.filter(line => /^\d+(?:-\d+)? \S+:\d+ /.test(line));
  if (rows.length !== expected.rows.length) return `printed ${rows.length} layer rows, checked ${expected.rows.length}`;
  const index = rows.findIndex((line, position) => {
    const prefix = expected.rows[position];
    return !line.startsWith(prefix) || ![undefined, '(', ' '].includes(line[prefix.length]);
  });
  return index < 0 ? undefined : `printed row ${index + 1} differs from the checked layer`;
}

export type AppAnswer = { text: string; error?: boolean; targetResolved?: true };

// Several apps answer one query: complete only when every app answered complete (or, once some app resolved the
// target, said cleanly that the target is not there), none failed, and none is still pending.
export function checkApps(input: { answers: readonly AppAnswer[]; pending: boolean }): { coverage: Coverage; absent: boolean[] } {
  const resolved = input.answers.some(answer => answer.targetResolved);
  const notes = (text: string) => text.trimEnd().split('\n').filter(line => line.startsWith(PARTIAL));
  const absent = input.answers.map(answer => resolved && !answer.error && answer.text.endsWith('\n# partial: target unresolved') &&
    notes(answer.text).length === 1);
  const appComplete = (answer: AppAnswer) => {
    const lines = answer.text.trimEnd().split('\n');
    return !answer.error && lines.at(-1)!.startsWith(COMPLETE) && !notes(answer.text).length &&
      lines.filter(line => line.startsWith(COMPLETE)).length === 1;
  };
  const coverage = !input.answers.length ? partial('no apps listed') : input.pending ? partial('remaining apps pending') :
    input.answers.every((answer, position) => absent[position] || appComplete(answer)) ? complete('all listed apps') :
      partial('see app results');
  return { coverage, absent };
}

// ---- chain witnesses -------------------------------------------------------------------------------------------------

const identifierPath = /^[\w$]+(?:\.[\w$]+)*$/;
const last = (name: string) => name.slice(name.lastIndexOf('.') + 1);
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const word = (token: string) => new RegExp(`(?:^|[^\\w$])${escape(token)}(?![\\w$])`);
const column = (line: string, token: string) => {
  const match = word(token).exec(line);
  return match ? match.index + match[0].length - token.length : -1;
};
const capital = (method: string) => method[0] + method.slice(1).toLowerCase();
// FastAPI `APIRouter(route_class=X)` or a route's `route_class_override=X`.
const routeClass = /^route_class(?:_override)?=[\w.]+$/;
const ginMethods = /\.(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Any|Handle|Match)\(/;
const catchAll = /(?:^|\/)(?:\*\w*|\{\*\w*\}|:?\w*\(\.\*\)|\{\w+:path\})(?:\/|$)/;
// The first argument of the registration is literally empty: `@Get()`, `GET("", ...)`, `get("/")`.
const emptyRegistration = /(?:@\w+\(\s*\)|[(,]\s*(["'`])\/?\1)/;

// A request path (or a pattern query's path) lies under the literal segments of `raw` that come before its first
// wildcard, parameter, group or unresolved piece; with none, it is the same path. Compared case-insensitively (Express
// default), so the test errs towards "may match".
const unmodelledSegment = /[*?+(){}:]|<\?>/;
function covers(raw: string, target: string) {
  const segments = raw.toLowerCase().split('/').filter(Boolean);
  const wanted = target.toLowerCase().split('/').filter(Boolean);
  const cut = segments.findIndex(segment => unmodelledSegment.test(segment));
  if (cut < 0) return segments.length === wanted.length && segments.every((segment, position) => segment === wanted[position]);
  return wanted.length >= cut && segments.slice(0, cut).every((segment, position) => segment === wanted[position]);
}

// Two route patterns may serve one request: segment by segment each pair is equal or holds a parameter, and a segment
// that may span several segments (or none) ends the comparison. Used for a pattern query against routes the
// framework adds, where neither side is a concrete request.
function overlaps(left: string, right: string) {
  const [a, b] = [left, right].map(raw => raw.toLowerCase().split('/').filter(Boolean));
  const wild = (segment: string) => /[*?+(){}:[\]]|<\?>/.test(segment);
  const open = (segment: string) => /[*?+(]|<\?>|:path\}/.test(segment);
  for (let position = 0; position < Math.min(a.length, b.length); position++) {
    if (open(a[position]) || open(b[position])) return true;
    if (!wild(a[position]) && !wild(b[position]) && a[position] !== b[position]) return false;
  }
  const longer = a.length > b.length ? a : b;
  return a.length === b.length || open(longer[Math.min(a.length, b.length)]);
}

// The path of a route whose matching `request()` cannot decide exactly, or undefined when the matcher models it:
// Nest/Express regex groups, optional or repeated parts and `{*splat}`; Starlette converters other than the built-in
// ones (and, in a pattern query, `{x:path}`, which the pattern matcher reads as one segment).
function opaque(framework: BackendIndex['framework'], route: BackendEndpoint, pattern: boolean) {
  // Express reads a parameter anywhere in a segment (`:name.:ext`, `:from-:to`, `v:id`); the matcher models only a
  // whole-segment `:name`.
  if (framework === 'nestjs') {
    const compound = route.path.split('/').some(segment => segment.includes(':') && !/^:\w+$/.test(segment));
    return compound || /[()*?+{}]/.test(route.path) ? route.path : undefined;
  }
  if (framework !== 'fastapi') return undefined;
  const converters = [...route.rawPath.matchAll(/\{\w+:(\w+)\}/g)].map(match => match[1]);
  const modelled = pattern ? ['int', 'float', 'str', 'uuid'] : ['int', 'float', 'str', 'uuid', 'path'];
  return converters.some(converter => !modelled.includes(converter)) ? route.rawPath : undefined;
}

type Layer = BackendLayer;
type Order = [phase: number, tier: number];

class Chain {
  private readonly index: BackendIndex;
  private readonly endpoint: BackendEndpoint;
  private readonly framework: BackendIndex['framework'];
  private readonly sources = new Map<string, Source | string>();

  constructor(private readonly input: Parameters<typeof ChainWitness.check>[0]) {
    this.index = input.subject.index;
    this.endpoint = input.subject.endpoint;
    this.framework = this.index.framework;
  }

  failure(): string | { expected: Expected } {
    const { endpoint } = this;
    const { shown } = this.input.subject;
    const expected: Expected = {
      route: `# route: ${endpoint.site.file}:${endpoint.site.line} ${endpoint.method} ${endpoint.path}`,
      rows: shown.map((id, position) => {
        const layer = this.index.layers[id];
        return `${position + 1} ${layer.file}:${layer.line} ${layer.kind} ${layer.name}`;
      }),
      handler: `handler ${endpoint.handler.file}:${endpoint.handler.line} ${endpoint.handler.name}`
    };
    const chain = this.input.subject.head?.chain ?? endpoint.chain;
    if (chain.length !== shown.length || chain.some((id, position) => shown[position] !== id)) return 'shown layers differ from the chain';
    const reason = this.uncertainty() ?? this.request() ?? this.site() ?? this.handler() ?? this.registeredVia() ??
      shown.map((id, position) => this.layer(this.index.layers[id], position + 1)).find(Boolean) ?? this.order();
    return reason ?? { expected };
  }

  // W0: a line is read only from a file the index hashed, and only while its content still has that hash.
  private line(file: string, line: number): string {
    let source = this.sources.get(file);
    if (source === undefined) {
      const indexed = Object.prototype.hasOwnProperty.call(this.input.files, file) ? this.input.files[file] : undefined;
      const read = !indexed ? undefined : this.input.expired() ? undefined : this.input.read(file);
      source = !indexed ? `${file} not indexed` : this.input.expired() && !read ? 'timed out' : !read ? `${file} unreadable` :
        read.sha1 !== indexed.sha1 ? `source changed since index (${file})` : read;
      this.sources.set(file, source);
    }
    if (typeof source === 'string') throw new Unproven(source);
    if (line < 1 || line > source.lines.length) throw new Unproven(`${file}:${line} out of range`);
    return source.lines[line - 1];
  }

  private lines(file: string) {
    this.line(file, 1);
    return this.sources.get(file) as Source;
  }

  private guard(check: () => string | undefined) {
    try {
      return check();
    } catch (error) {
      if (error instanceof Unproven) return error.message;
      throw error;
    }
  }

  // W6
  private uncertainty() {
    const { index, endpoint } = this;
    const head = this.input.subject.head;
    if (!index.version.verified) return 'framework version not verified';
    if (endpoint.flags?.includes('cond')) return 'handler registered conditionally';
    if ([...endpoint.notes ?? [], ...index.notes ?? []].some(note => note.startsWith('# assumes'))) return 'assumed default';
    const issue = index.issues.find(entry => !entry.endpoints || entry.endpoints.includes(endpoint.id) || !!head && entry.endpoints.includes(head.id));
    if (issue) return `issue ${issue.reason} (${issue.file}:${issue.line})`;
    return undefined;
  }

  // W1: the request selects this endpoint and no other indexed route takes it first.
  private request() {
    const { index, endpoint, framework } = this;
    const request = /^(\w+)\s+(\/.*)$/.exec(this.input.request);
    const method = request?.[1].toUpperCase();
    const path = request?.[2] ?? this.input.request;
    if (!path.startsWith('/')) return 'request is not a path';
    if (endpoint.path.includes('<?>')) return 'route path unresolved';
    if (endpoint.shadow) return 'route behind an unresolved mount';
    // A pattern query names a route by its parameters (`:id`, `{id}`, `[id]`) or a Gin catch-all (`*filepath`).
    const pattern = /(?:^|\/)(?::\w+|\*)|[{}\[\]]/.test(path);
    const gin = framework === 'gin';
    const ginTarget = path.replace(/([\[{])(\w+)[\]}]/g, ':$2');
    const eligible = (other: BackendEndpoint) => !method || other.method === method || other.method === '*' ||
      framework === 'nestjs' && method === 'HEAD' && other.method === 'GET';
    const literalPrefix = (raw: string) => raw.slice(0, raw.search(/\{|<\?>|$/));
    const matches = (other: BackendEndpoint, target: string) => pattern ? (gin ? other.path === ginTarget : other.path === path ||
      matchPath(path, other.path)) : framework === 'fastapi' ? target.startsWith(literalPrefix(other.rawPath)) && matchStarlettePath(other.rawPath, target) :
      gin ? matchGinPath(other.path, ginTarget) : matchPath(other.path, target, false, framework === 'nestjs');
    if (!eligible(endpoint)) return `route method ${endpoint.method} does not serve ${method}`;
    // A request that reaches the route only through a trailing-slash redirect gets the redirect, not this chain (and the
    // redirect itself can be switched off with `redirect_slashes=False`).
    if (!matches(endpoint, path)) return 'route does not match the request';
    const target = path;
    if (framework === 'fastapi' && !pattern && index.endpoints.some(other => starletteUuidDependent(other.rawPath, path))) {
      return 'uuid matching depends on the Starlette version';
    }
    // Routes the framework or a static-file call adds (not indexed endpoints) may answer the request instead. A pattern
    // query is weighed against every request it stands for. Gin: a request the static route's pattern matches, or one
    // under its literal prefix unless this route is that exact literal path (`Static("/docs")` serves `/docs/*filepath`,
    // and an exact `GET /docs` route keeps `/docs`).
    const literalRoute = gin && endpoint.path === ginTarget && !/[:*]|<\?>/.test(endpoint.path);
    const builtin = index.builtins?.find(entry => (!method || entry.methods.includes(method)) && (pattern ?
      covers(entry.rawPath, gin ? ginTarget : path) || overlaps(entry.rawPath, gin ? ginTarget : path) :
      gin ? matchGinPath(entry.rawPath, ginTarget) || !literalRoute && covers(entry.rawPath, ginTarget) : matchStarlettePath(entry.rawPath, path)));
    if (builtin) return `${builtin.reason} (${builtin.file}:${builtin.line})`;
    const appOf = (other: BackendEndpoint) => other.app ? `${other.app.file}:${other.app.line}` : '';
    for (const other of index.endpoints) {
      if (this.input.expired()) return 'timed out';
      if (other === endpoint || other.shadow?.absent || !eligible(other)) continue;
      // A path the matchers here do not model (regex groups, Express 5 `{*x}`, a Starlette `{x:path}` in a pattern query)
      // may take any request under its literal prefix.
      const unmodelled = opaque(framework, other, pattern);
      // A pattern query stands for every request it matches, so any route that can take one of them competes: segment by
      // segment equal (case-insensitively) or a parameter on either side.
      const competes = pattern ? overlaps(framework === 'fastapi' ? other.rawPath : other.path, gin ? ginTarget : target) : matches(other, target);
      if (!competes && !(unmodelled !== undefined && covers(unmodelled, gin ? ginTarget : target))) continue;
      const where = `${other.method} ${other.path} (${other.site.file}:${other.site.line})`;
      if (appOf(other) !== appOf(endpoint)) return `request also matches ${where} in another app`;
      if (other.command?.name !== endpoint.command?.name) {
        if (endpoint.command?.preferred && !other.command?.preferred) continue;
        return `request also matches ${where} of another command`;
      }
      if (!method) return `request also matches ${where}`;
      if (gin ? compareGinPaths(other.path, endpoint.path) <= 0 : other.id < endpoint.id) return `request is taken first by ${where}`;
    }
    // A concrete request that a catch-all takes may belong to a route an unresolved registration adds. An issue at an
    // indexed route's own registration is that route, already weighed above.
    const registered = new Set(index.endpoints.map(other => `${other.site.file}:${other.site.line}`));
    if (!pattern && (catchAll.test(endpoint.path) || catchAll.test(endpoint.rawPath)) &&
      index.issues.some(issue => issue.endpoints?.length === 0 && !registered.has(`${issue.file}:${issue.line}`))) {
      return 'catch-all route while registrations are unresolved';
    }
    return undefined;
  }

  // W2: the registration line names the method and the last path segment (or an empty path).
  private site() {
    return this.guard(() => {
      const { endpoint, framework } = this;
      const text = this.statement(endpoint.site.file, endpoint.site.line);
      const method = endpoint.method;
      const lower = method.toLowerCase();
      // Starlette upper-cases `methods=["get"]`; Go `"GET"` and `http.MethodGet` are exact.
      const quoted = new RegExp(`["'\`]${framework === 'fastapi' ? [...method].map(char => `[${char}${char.toLowerCase()}]`).join('') : method}["'\`]|\\bMethod${capital(method)}\\b`);
      const named = framework === 'gin' ? method !== '*' && (new RegExp(`\\.${method}\\(`).test(text) || /\.Any\(/.test(text) ||
        /\.(?:Handle|Match)\(/.test(text) && quoted.test(text)) :
        framework === 'fastapi' ? method === '*' ? /\.mount\(|\bMount\(/.test(text) : new RegExp(`\\.${lower}\\(`).test(text) ||
          /\b(?:api_route|add_api_route)\(/.test(text) && (quoted.test(text) || method === 'GET' && !/\bmethods\s*=/.test(text)) ||
          /(?:\.route|\.add_route|\bRoute)\(/.test(text) && (quoted.test(text) || ['GET', 'HEAD'].includes(method) && !/\bmethods\s*=/.test(text)) :
          method === '*' ? /@All\(/.test(text) : new RegExp(`@${capital(method)}\\(|\\.${lower}\\(`).test(text) || method === 'GET' && /@Sse\(/.test(text);
      if (!named) return `route method ${method} not named at ${endpoint.site.file}:${endpoint.site.line}`;
      const segments = endpoint.rawPath.split('/').filter(Boolean);
      const mounted = framework === 'fastapi' && method === '*' && /^\{\w+:path\}$/.test(segments.at(-1) ?? '') && segments.length > 1;
      const tail = mounted ? segments.at(-2) : segments.at(-1);
      // The segment is a path piece of a literal: after a quote or slash, before a quote, slash or `?`.
      const piece = tail !== undefined && new RegExp(`["'\`/]${escape(tail)}(?=["'\`/?]|$)`).test(text);
      if (piece || emptyRegistration.test(text)) return undefined;
      return `route path ${endpoint.rawPath} not registered at ${endpoint.site.file}:${endpoint.site.line}`;
    });
  }

  // W3: the handler is declared on its line and bound to the registration.
  private handler() {
    return this.guard(() => {
      const { endpoint, framework } = this;
      const { handler, site } = endpoint;
      const at = `${handler.file}:${handler.line}`;
      const siteText = this.line(site.file, site.line);
      if (framework === 'fastapi' && handler.name.startsWith('mount ')) {
        const app = handler.name.slice(6);
        const call = this.statement(site.file, site.line);
        return handler.file === site.file && handler.line === site.line && identifierPath.test(app) && word(last(app)).test(call) &&
          /\.mount\(|\bMount\(/.test(siteText) ? undefined : `mounted app ${app} not named at ${site.file}:${site.line}`;
      }
      if (!identifierPath.test(handler.name)) return `handler ${handler.name} has no source name`;
      const name = last(handler.name);
      const text = this.line(handler.file, handler.line);
      const declared = framework === 'fastapi' ? new RegExp(`\\bdef\\s+${escape(name)}\\s*\\(`) :
        framework === 'gin' ? new RegExp(`\\bfunc\\s+(?:\\([^)]*\\)\\s*)?${escape(name)}\\s*[\\[(]`) :
          new RegExp(`(?:\\bfunction\\s*\\*?\\s*${escape(name)}\\b|\\b(?:const|let|var)\\s+${escape(name)}\\b|(?:^|[^\\w$.])${escape(name)}\\s*\\()`);
      if (!declared.test(text)) return `handler ${handler.name} not declared at ${at}`;
      if (framework !== 'gin' && siteText.trim().startsWith('@')) {
        // On one line (`@Get() check() {}`), the declaration follows the decorator.
        const sameLine = handler.file === site.file && handler.line === site.line &&
          siteText.search(declared) > siteText.indexOf('@');
        if (!sameLine && (handler.file !== site.file || handler.line <= site.line || !this.decoratorRun(site.file, site.line, handler.line))) {
          return `handler ${handler.name} at ${at} is not the one decorated at ${site.file}:${site.line}`;
        }
      } else if (!word(name).test(this.statement(site.file, site.line))) return `handler ${handler.name} not passed at ${site.file}:${site.line}`;
      if (framework === 'nestjs' && handler.name.includes('.')) {
        const owner = handler.name.slice(0, handler.name.indexOf('.'));
        const classLine = this.classAbove(handler);
        if (!classLine || !new RegExp(`\\bclass\\s+${escape(owner)}\\b`).test(this.line(handler.file, classLine))) {
          return `handler ${handler.name} is not a method of class ${owner} (${at})`;
        }
      }
      return undefined;
    });
  }

  // W7 (endpoint): every hop of a `# registered via` note names its callee on the cited line.
  private registeredVia() {
    return this.guard(() => {
      for (const note of this.endpoint.notes ?? []) {
        if (!note.startsWith('# registered via: ')) continue;
        for (const hop of note.slice('# registered via: '.length).split(' > ')) {
          const located = /^(.*) at (\S+):(\d+)$/.exec(hop);
          if (!located) {
            if (/^(?:cobra|cli) "[^"]*" \w+$/.test(hop)) continue;
            return /^\.\.\. \d+ calls$/.test(hop) ? 'registered-via note shortened' : `registered-via hop ${hop} has no location`;
          }
          if (!Object.prototype.hasOwnProperty.call(this.input.files, located[2])) return 'registered-via note shortened';
          const callee = located[1].slice(0, located[1].includes('(') ? located[1].indexOf('(') : undefined).trim();
          const name = last(callee);
          if (!identifierPath.test(callee) || !word(name).test(this.line(located[2], Number(located[3])))) {
            return `registered-via hop ${callee} not called at ${located[2]}:${located[3]}`;
          }
        }
      }
      return undefined;
    });
  }

  // W4, W4b, W5, W7 (layer)
  private layer(layer: Layer, position: number) {
    return this.guard(() => {
      const at = `${layer.file}:${layer.line}`;
      const label = `layer ${position} ${layer.name}`;
      if (!identifierPath.test(layer.name)) return `layer ${position} has no source name (${layer.name})`;
      if (layer.flags?.some(flag => flag !== 'yield')) return `${label} is ${layer.flags.filter(flag => flag !== 'yield').join(', ')}`;
      const text = this.statement(layer.file, layer.line);
      const name = last(layer.name);
      // A row from a composite decorator is named and registered in that decorator's declaration.
      const composite = this.composite(layer, text);
      const read = composite ?? text;
      const implied = this.framework === 'gin' && /^gin\.(?:Logger|Recovery)$/.test(layer.name) && /\bDefault\(\)/.test(text) ||
        this.framework === 'nestjs' && layer.name === 'cors' && /\benableCors\(|\bcors\s*:/.test(text) ||
        this.decoratedMiddleware(layer, text) || this.instance(layer, text) !== undefined || this.routeSubclass(layer, text);
      if (!implied && !word(name).test(read)) return `${label} not named at ${at}`;
      if (!this.construct(layer).test(text) && !(composite && this.construct(layer).test(composite))) return `${label} not registered as ${layer.kind} at ${at}`;
      return this.binding(layer, label, text) ?? this.via(layer, label, text, composite) ?? this.definition(layer, label);
    });
  }

  private construct(layer: Layer): RegExp {
    switch (this.framework) {
      case 'nestjs':
        return layer.kind === 'guard' ? /\bUseGuards\(|\bAPP_GUARD\b|\.useGlobalGuards\(/ :
          layer.kind === 'interceptor' ? /\bUseInterceptors\(|\bAPP_INTERCEPTOR\b|\.useGlobalInterceptors\(/ :
            layer.kind === 'pipe' ? layer.scope === 'param' ? /@\w+\(/ : /\bUsePipes\(|\bAPP_PIPE\b|\.useGlobalPipes\(/ :
              layer.kind === 'middleware' ? /\.use\(|\.apply\(|\benableCors\(|\bcors\s*:|\.addHook\(/ : /$^/;
      case 'gin':
        // `.Handlers` covers direct writes of a router's handler list (`r.Handlers = append(r.Handlers, B)`).
        return layer.kind === 'engine-middleware' ? /\.Use\(|\bDefault\(\)|\.Handlers\b/ : layer.kind === 'group-middleware' ? /\.Use\(|\.Group\(|\.Handlers\b/ :
          layer.kind === 'route-middleware' ? ginMethods : /$^/;
      case 'fastapi':
        return layer.kind === 'middleware' ? /\badd_middleware\(|\bMiddleware\(|^\s*@[\w.]+\.middleware\(\s*(?:middleware_type\s*=\s*)?["']http["']\s*,?\s*\)/ : layer.kind === 'dependency' ? /\bDepends\(|\bSecurity\(/ :
          layer.kind === 'route-middleware' && layer.via?.some(entry => routeClass.test(entry)) ? /\broute_class(?:_override)?\s*=/ : /$^/;
      default:
        return /$^/;
    }
  }

  // W4b: rows with a local anchor sit where the anchor says.
  private binding(layer: Layer, label: string, text: string) {
    const { endpoint, framework } = this;
    const { site, handler } = endpoint;
    const at = `${layer.file}:${layer.line}`;
    if (framework === 'gin') {
      if (layer.scope === 'route') {
        return layer.file === site.file && this.within(site.file, site.line, layer.line) ? undefined : `${label} at ${at} is outside the route call`;
      }
      // The route takes effect where its registration runs: the route call, or a call on its `# registered via` trail.
      // The Use takes effect on its line, or where its own function is called (`setupMiddleware(r)` before `r.GET`,
      // with `setupMiddleware` declared anywhere in the file). The first registration in the Use's function, or else
      // in a function that calls the Use's helper, decides.
      const registrations = this.registrations().filter(entry => entry.file === layer.file);
      const own = this.goFunction(layer.file, layer.line);
      const placed = registrations.map(entry => {
        const fn = this.goFunction(entry.file, entry.line);
        return { entry, position: fn === undefined ? undefined : fn === own ? layer.line : undefined };
      }).find(entry => entry.position !== undefined) ?? registrations.map(entry => {
        const fn = this.goFunction(entry.file, entry.line);
        return { entry, position: fn === undefined ? undefined : this.goPosition(layer.file, layer.line, fn) };
      }).find(entry => entry.position !== undefined);
      const anchor = placed?.entry ?? site;
      const position = placed?.position ?? layer.line;
      return layer.file === anchor.file && position > anchor.line ? `${label} at ${at} is registered after the route (${anchor.file}:${anchor.line})` : undefined;
    }
    if (framework === 'fastapi') {
      if (layer.scope === 'route' && layer.kind === 'dependency') {
        return layer.file === site.file && this.within(site.file, site.line, layer.line) ? undefined : `${label} at ${at} is outside the route call`;
      }
      if (layer.scope !== 'param') return undefined;
      const trail = layer.via?.find(entry => entry.startsWith('via '))?.slice(4);
      const owner = this.owner(layer);
      if (!owner || !identifierPath.test(owner)) return `${label} has no owning signature`;
      const direct = !trail!.includes(' > ') && owner === last(handler.name);
      const start = direct ? handler.file === layer.file ? handler.line : undefined : this.declarationAbove(layer.file, layer.line, owner);
      return start !== undefined && this.within(layer.file, start, layer.line) ? undefined : `${label} at ${at} is not a parameter of ${owner}`;
    }
    if (framework !== 'nestjs') return `${label} framework not checked`;
    if (layer.scope === 'param') {
      return layer.file === handler.file && this.within(handler.file, handler.line, layer.line) ? undefined :
        `${label} at ${at} is not a parameter of ${handler.name}`;
    }
    if (layer.scope === 'method') {
      const own = layer.line === handler.line && column(text, last(layer.name)) < text.search(new RegExp(`(?:^|[^\\w$.@])${escape(last(handler.name))}\\s*\\(`));
      return layer.file === handler.file && (own || layer.line < handler.line && this.decoratorRun(layer.file, layer.line, handler.line)) ? undefined :
        `${label} at ${at} does not decorate ${handler.name}`;
    }
    if (layer.scope === 'controller') {
      const classLine = this.classAbove(handler);
      const before = (line: number) => layer.line < line ? this.decoratorRun(layer.file, layer.line, line) :
        layer.line === line && column(text, last(layer.name)) < text.search(/\bclass\s/);
      return classLine && layer.file === handler.file && before(classLine) ? undefined : `${label} at ${at} does not decorate the class of ${handler.name}`;
    }
    if (layer.kind === 'middleware' && layer.scope === 'app') {
      // `"/api"` (app.use), or `server.use "/api"` on a supplied outer server.
      const mount = layer.via?.map(entry => /^(?:[\w$.]+\s+)?(["'`])(\/.*)\1$/.exec(entry)?.[2]).find(Boolean);
      // Express matches mount paths case-insensitively by default.
      const base = mount?.replace(/\/$/, '').toLowerCase();
      return base === undefined || (endpoint.path.toLowerCase() + '/').startsWith(base + '/') ? undefined :
        `${label} is mounted at ${mount}, not over ${endpoint.path}`;
    }
    if (layer.kind === 'middleware' && layer.scope === 'module') {
      const target = layer.via?.map(entry => /^forRoutes (.+) at (\S+):(\d+)$/.exec(entry)).find(Boolean);
      if (!target) return `${label} has no forRoutes target`;
      const [routesFile, routesLine] = [target[2], Number(target[3])];
      const routesText = this.statement(routesFile, routesLine);
      // Every `.exclude()` from apply() through forRoutes() (a formatter puts it on its own line between them).
      const between = routesFile === layer.file && routesLine > layer.line && routesLine - layer.line <= 40 ?
        this.lines(layer.file).lines.slice(layer.line - 1, routesLine - 1).join('\n') : text;
      const excluded = this.excluded(between + '\n' + routesText);
      if (excluded) return `${label} exclude() ${excluded} at ${at}`;
      const value = target[1];
      // A `const catsGet = { path: 'cats', method: RequestMethod.GET }` named by `forRoutes(catsGet)` is read where it is
      // declared in the forRoutes file (one declaration only).
      const constant = /^[A-Za-z_$][\w$]*$/.test(value) && !handler.name.startsWith(value + '.') ? this.constObject(routesFile, value) : undefined;
      const shown = constant?.replace(/\s+/g, ' ') ?? value;
      const read = constant ?? routesText;
      // `forRoutes('cats')`, or `forRoutes({ path: 'cats', method: RequestMethod.GET })`.
      const object = /^\{\s*path\s*:\s*(["'`])(.*?)\1\s*,\s*method\s*:\s*RequestMethod\.(\w+)\s*,?\s*\}$/.exec(shown);
      const literal = object ? object[2] : constant === undefined ? /^(["'`])(.*)\1$/.exec(value)?.[2] : undefined;
      if (literal !== undefined) {
        const method = object?.[3] ?? 'ALL';
        if (!read.includes(literal) || object && !word(`RequestMethod.${method}`).test(read)) {
          return `${label} forRoutes ${value} not found at ${routesFile}:${routesLine}`;
        }
        if (!this.servesMethod(method)) return `${label} forRoutes ${value} does not serve ${this.requestMethod()}`;
        return this.forRoutesCovers(layer, literal, method === 'ALL') ? undefined : `${label} forRoutes ${value} does not cover ${endpoint.path}`;
      }
      return handler.name.startsWith(value + '.') ? undefined : `${label} forRoutes target ${value} not verified`;
    }
    return undefined;
  }

  // Nest mounts a `forRoutes` path under the global prefix (or without it, for a path excluded from the prefix), with
  // `use` (a segment prefix) for RequestMethod.ALL and as an exact route for one method. The literal text before the
  // first wildcard, parameter, group or optional part must be where the route path starts.
  private forRoutesCovers(layer: Layer, literal: string, use: boolean) {
    const prefix = layer.via?.map(entry => /^prefix (["'`])(.*)\1 at \S+$/.exec(entry)?.[2]).find(value => value !== undefined);
    const join = (...parts: string[]) => '/' + parts.flatMap(part => part.split('/')).filter(Boolean).join('/').toLowerCase();
    const trimmed = literal.replace(/^\//, '');
    const cut = trimmed.search(/[*:({?+]/);
    const fixed = cut < 0 ? trimmed : trimmed.slice(0, cut);
    const route = this.endpoint.path.toLowerCase();
    // One method's exact route with whole-segment parameters (`users/:id`): every route segment lies under the forRoutes
    // segment (a parameter takes any one segment; a route parameter is covered only by a parameter).
    const param = /^:\w+$/;
    if (!use && cut >= 0 && trimmed.split('/').every(segment => param.test(segment) || !/[*:({?+]/.test(segment))) {
      const wanted = route.split('/').filter(Boolean);
      return [...prefix ? [join(prefix, trimmed)] : [], join(trimmed)].some(base => {
        const segments = base.split('/').filter(Boolean);
        return segments.length === wanted.length && segments.every((segment, position) =>
          param.test(segment) || !param.test(wanted[position]) && segment === wanted[position]);
      });
    }
    return [...prefix ? [join(prefix, fixed)] : [], join(fixed)].some(base => {
      if (base === '/') return use || cut < 0 && route === '/';
      if (cut >= 0) return use && route.startsWith(fixed === '' || fixed.endsWith('/') ? base + '/' : base);
      return route === base || use && route.startsWith(base + '/');
    });
  }

  // The method the query asked for (the route's own method when the query names none).
  private requestMethod() {
    return /^(\w+)\s+\//.exec(this.input.request)?.[1].toUpperCase() ?? this.endpoint.method;
  }

  // A Nest middleware bound to `RequestMethod.<method>` runs for this request (Express `app.get` also takes HEAD).
  private servesMethod(method: string) {
    const asked = this.requestMethod();
    return method === 'ALL' || method === asked || asked === 'HEAD' && method === 'GET';
  }

  // The object literal a file's one `const <name> = {` declaration holds, or undefined.
  private constObject(file: string, name: string) {
    const declaration = new RegExp(`^\\s*(?:export\\s+)?const\\s+${escape(name)}\\s*(?::[^=]*)?=\\s*\\{`);
    const found = this.lines(file).lines.flatMap((text, position) => declaration.test(text) ? [position + 1] : []);
    return found.length === 1 ? this.object(file, found[0]) : undefined;
  }

  // The array literal a file's one `const <name> = [` declaration holds (40 lines at most), or undefined.
  private constArray(file: string, name: string) {
    const declaration = new RegExp(`^\\s*(?:export\\s+)?const\\s+${escape(name)}\\s*(?::[^=]*)?=\\s*\\[`);
    const { lines } = this.lines(file);
    const found = lines.flatMap((text, position) => declaration.test(text) ? [position + 1] : []);
    if (found.length !== 1) return undefined;
    let text = lines[found[0] - 1].slice(lines[found[0] - 1].indexOf('[', lines[found[0] - 1].indexOf('=')));
    let depth = this.depth(file, text, '[]');
    for (let current = found[0] + 1; depth > 0 && current <= Math.min(lines.length, found[0] + 40); current++) {
      text += '\n' + lines[current - 1];
      depth += this.depth(file, lines[current - 1], '[]');
    }
    if (depth > 0) return undefined;
    // Cut after the bracket that closes the array.
    let level = 0;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (char === '"' || char === "'" || char === '`') {
        const close = text.indexOf(char, i + 1);
        if (close < 0) return undefined;
        i = close;
      } else if (char === '[') level++;
      else if (char === ']' && --level === 0) return text.slice(0, i + 1);
    }
    return undefined;
  }

  // Nest `exclude(...)` calls in the text: undefined when every excluded literal is a fixed path other than this route.
  private excluded(text: string): string | undefined {
    for (let from = text.indexOf('.exclude('); from >= 0; from = text.indexOf('.exclude(', from + 1)) {
      const found = this.excludedAt(text, from);
      if (found) return found;
    }
    return undefined;
  }

  private excludedAt(text: string, start: number) {
    let depth = 0;
    let end = start + '.exclude'.length;
    for (; end < text.length; end++) {
      if (text[end] === '(') depth++;
      else if (text[end] === ')' && --depth === 0) break;
    }
    // `{ path: 'cats/create', method: RequestMethod.POST }` excludes only that method (a GET one also a HEAD request).
    let dropped = 0;
    const args = text.slice(start + '.exclude('.length, end).replace(
      /\{\s*path\s*:\s*(["'`])(.*?)\1\s*,\s*method\s*:\s*RequestMethod\.(\w+)\s*,?\s*\}/g,
      (whole, _quote, _path, method: string) => this.servesMethod(method) ? whole : (dropped++, ''));
    const literals = [...args.matchAll(/(["'`])(.*?)\1/g)].map(match => match[2]);
    const rest = args.replace(/(["'`])(.*?)\1/g, '').replace(/\bRequestMethod\.\w+|\b(?:path|method)\b/g, '');
    if (end >= text.length || /[\w$]/.test(rest) || !literals.length && !dropped) return 'not literal';
    const route = this.endpoint.path.replace(/^\//, '');
    const hit = literals.find(literal => /[*:(]/.test(literal) || route === literal.replace(/^\//, '') || route.endsWith('/' + literal.replace(/^\//, '')));
    return hit === undefined ? undefined : `matches ${hit}`;
  }

  // W7 (layer): locations named in `via` hold the named token; quoted literals and `@Decorator`s are on the row's line.
  private via(layer: Layer, label: string, text: string, composite?: string) {
    for (const entry of layer.via ?? []) {
      let rest = entry;
      // An entry that names a location describes that statement (`forRoutes { path: 'cats', ... } at m.ts:9`): its
      // literals are read there; otherwise on the row's own statement.
      let where = { text, at: `${layer.file}:${layer.line}` };
      for (const ref of entry.matchAll(/(\S+) at ([^\s:;]+):(\d+)/g)) {
        rest = rest.replace(ref[0], '');
        const quoted = /^(["'`])(.*)\1$/.exec(ref[1])?.[2];
        const token = quoted ?? (ref[1].includes('/') ? ref[1].split('/').filter(Boolean).at(-1) ?? '' : last(ref[1]));
        const cited = this.line(ref[2], Number(ref[3]));
        if (!token || !(quoted !== undefined || ref[1].includes('/') ? cited.includes(token) : word(token).test(cited))) {
          return `${label} via ${ref[1]} not found at ${ref[2]}:${ref[3]}`;
        }
        where = { text: this.statement(ref[2], Number(ref[3])), at: `${ref[2]}:${ref[3]}` };
      }
      for (const literal of rest.matchAll(/(["'`])(.*?)\1/g)) {
        if (!where.text.includes(literal[2])) return `${label} via literal ${literal[0]} not on ${where.at}`;
      }
      const decorator = /^(?:via )?@(\w+)/.exec(rest.trim());
      // A decorator a composite applies is called in the composite's declaration.
      const applied = composite !== undefined && new RegExp(`(?:^|[^\\w$.])${decorator?.[1]}\\(`).test(composite);
      if (decorator && !applied && !new RegExp(`@${decorator[1]}\\b`).test(text)) return `${label} via @${decorator[1]} not on ${layer.file}:${layer.line}`;
    }
    return undefined;
  }

  // W5: a definition site declares the layer's name (decorator lines above the declaration allowed).
  private definition(layer: Layer, label: string) {
    if (!layer.def) return undefined;
    const [file, line] = layer.def;
    const name = escape(last(layer.name));
    const declaration = new RegExp(`\\b(?:class|def|function|interface|type|const|let|var)\\s+${name}\\b|\\bfunc\\s+(?:\\([^)]*\\)\\s*)?${name}\\s*[\\[(]`);
    const { lines } = this.lines(file);
    for (let offset = 0; offset <= 4 && line + offset <= lines.length; offset++) {
      if (declaration.test(lines[line + offset - 1])) return undefined;
    }
    if (this.instance(layer) !== undefined) return undefined;
    // A definition inside the class body (FastAPI `route_class` -> its `get_route_handler`): the method's class is the layer.
    if (/^\s*(?:async\s+)?def\s+\w+\s*\(/.test(lines[line - 1] ?? '')) {
      const indent = /^\s*/.exec(lines[line - 1])![0].length;
      for (let current = line - 1; current >= 1; current--) {
        const text = lines[current - 1];
        if (!text.trim() || /^\s*[#@]/.test(text)) continue;
        if (/^\s*/.exec(text)![0].length < indent) return new RegExp(`^\\s*class\\s+${name}\\b`).test(text) ? undefined : `${label} not declared at def ${file}:${line}`;
      }
    }
    return `${label} not declared at def ${file}:${line}`;
  }

  // W8: rows are in the order the framework runs them.
  private order() {
    return this.guard(() => {
      const layers = this.input.subject.shown.map(id => this.index.layers[id]);
      let previous: Order[] | undefined;
      const after = (a: Order, b: Order) => b[0] > a[0] || b[0] === a[0] && b[1] >= a[1];
      for (const [position, layer] of layers.entries()) {
        const order = this.rank(layer);
        if (!order) return `layer ${position + 1} ${layer.name}: ${layer.kind} at ${layer.scope} scope has no checked order`;
        // Every tier either row may run at must keep this order.
        if (previous && !previous.every(a => order.every(b => after(a, b)))) {
          return previous.some(a => order.some(b => after(a, b))) ?
            `layer ${position + 1} ${layer.name} (${layer.kind}, ${layer.scope}) may run before layer ${position} (provider scope not proven)` :
            `layer ${position + 1} ${layer.name} (${layer.kind}, ${layer.scope}) runs before layer ${position}`;
        }
        previous = order;
        // FastAPI solves a dependency's own parameters first: no row may be a parameter of a row shown before it.
        const owner = this.framework === 'fastapi' && layer.kind === 'dependency' && layer.scope === 'param' ? this.owner(layer) : undefined;
        // A callable instance's parameters belong to its class (`RoleChecker.__call__.db` -> RoleChecker).
        const ownerName = owner === undefined ? undefined : /(?:^|\.)([\w$]+)\.__call__$/.exec(owner)?.[1] ?? last(owner);
        const parent = ownerName === undefined ? -1 : layers.findIndex((entry, at) => at < position && entry.kind === 'dependency' &&
          last(entry.name) === ownerName);
        if (parent >= 0) return `layer ${position + 1} ${layer.name} is a parameter of layer ${parent + 1} ${layers[parent].name}, which runs first`;
        const before = layers[position - 1];
        const problem = before && this.pair(before, layer);
        if (problem) return `layer ${position + 1} ${layer.name} ${problem} layer ${position} ${before.name}`;
      }
      return undefined;
    });
  }

  // The tiers a row may run at: one, or both static and request-scoped for a Nest `APP_*` provider whose scope is not
  // decided.
  private rank(layer: Layer): Order[] | undefined {
    switch (this.framework) {
      case 'nestjs': {
        // Middleware: bootstrap `app.use` before the module middleware `app.init()` registers. Guards, interceptors and
        // pipes: static `APP_*` providers (applied during NestFactory.create) before `useGlobal*`, request-scoped `APP_*`
        // after them, then controller, method and parameter enhancers.
        const phase = ['middleware', 'guard', 'interceptor', 'pipe'].indexOf(layer.kind);
        if (phase === 0) {
          const tier = ['app', 'module'].indexOf(layer.scope);
          return tier < 0 ? undefined : [[0, tier]];
        }
        if (phase < 0) return undefined;
        if (layer.scope === 'module') {
          const scoped = this.requestScoped(layer);
          return scoped === undefined ? undefined : scoped === 'maybe' ? [[phase, 0], [phase, 2]] : [[phase, scoped ? 2 : 0]];
        }
        const tier = ['', 'app', '', 'controller', 'method', 'param'].indexOf(layer.scope);
        return tier < 1 ? undefined : [[phase, tier]];
      }
      case 'gin': {
        const tier = ['engine-middleware', 'group-middleware', 'route-middleware'].indexOf(layer.kind);
        return tier < 0 || ['app', 'group', 'route'][tier] !== layer.scope ? undefined : [[0, tier]];
      }
      case 'fastapi': {
        if (layer.kind === 'middleware') return layer.scope === 'app' ? [[0, 0]] : undefined;
        if (layer.kind === 'route-middleware') return layer.via?.some(entry => routeClass.test(entry)) ? [[1, 0]] : [[3, 0]];
        if (layer.kind !== 'dependency') return undefined;
        if (layer.scope !== 'param') {
          const tier = ['app', 'router', 'route'].indexOf(layer.scope);
          return tier < 0 ? undefined : [[2, tier]];
        }
        const trail = layer.via?.find(entry => entry.startsWith('via '))?.slice(4) ?? '';
        const root = /^(app|router|route) dependencies\b/.exec(trail)?.[1];
        return [[2, root ? ['app', 'router', 'route'].indexOf(root) : 3]];
      }
      default:
        return undefined;
    }
  }

  // A Nest `APP_*` provider is request-scoped when its provider object or its class decorator says so, and may be when
  // it can receive an injected dependency (Nest makes a provider request-scoped when anything it injects is: a
  // constructor parameter, an `@Inject` property, an inherited constructor, a factory's `inject`). Undefined (unproven)
  // when the provider object (from the first `{` on the row's line, possibly over several lines) is not this one
  // provider, the class declaration or body is not found, a `scope` is set to something else, or the provider aliases
  // another one (`useExisting`: the scope is the aliased provider's, which may be registered with its own `scope`).
  private requestScoped(layer: Layer): boolean | 'maybe' | undefined {
    const text = this.object(layer.file, layer.line);
    const token = { guard: 'APP_GUARD', interceptor: 'APP_INTERCEPTOR', pipe: 'APP_PIPE' }[layer.kind as string];
    if (!text || !token || (text.match(/\bprovide\s*:/g) ?? []).length !== 1 || !new RegExp(`\\bprovide\\s*:\\s*${token}\\b`).test(text) ||
      !word(last(layer.name)).test(text) || /\buseExisting\s*:/.test(text)) return undefined;
    const scoped = (region: string) => /\bScope\.(?:REQUEST|TRANSIENT)\b/.test(region) ? true : /\bscope\b/.test(region) ? undefined : false;
    const provider = scoped(text);
    if (provider !== false) return provider;
    if (/\binject\s*:/.test(text)) return 'maybe';
    // A factory without `inject` or a value receives no dependency: it stays static.
    if (/\buse(?:Factory|Value)\s*:/.test(text)) return false;
    if (!/\buseClass\s*:/.test(text) || !layer.def) return undefined;
    // The def is the class line or one of its decorators: read from the first decorator above it to the class line.
    const [file, line] = layer.def;
    const { lines } = this.lines(file);
    let end = line;
    while (end <= Math.min(lines.length, line + 6) && !/\bclass\s+\w+/.test(lines[end - 1])) end++;
    if (end > lines.length || !/\bclass\s+\w+/.test(lines[end - 1])) return undefined;
    let start = line;
    while (start > Math.max(1, line - 6) && /^\s*(?:@|[})\]]|[\w$]+\s*:)/.test(lines[start - 2])) start--;
    const region = lines.slice(start - 1, end).join('\n');
    // `@Injectable(options)` reads the options where they are declared; an argument that is neither an object literal
    // nor one const object in this file leaves the scope unproven.
    const argument = /@Injectable\(\s*([^)]*?)\s*\)/.exec(region)?.[1];
    const options = !argument ? '' : argument.startsWith('{') ? argument : /^[A-Za-z_$][\w$]*$/.test(argument) ? this.constObject(file, argument) : undefined;
    if (options === undefined || /\.\.\./.test(options)) return undefined;
    const decorated = scoped(region.replace(/@Injectable\([^)]*\)/, '') + '\n' + options);
    if (decorated !== false) return decorated;
    const body = this.classBody(lines, end);
    if (body === undefined) return undefined;
    // Nest's own `Reflector` is a static singleton: a constructor that injects only it receives nothing request-scoped.
    const parameters = /\bconstructor\s*\(([^)]*)\)/.exec(body)?.[1].trim();
    const onlyReflector = !!parameters && parameters.split(',').filter(part => part.trim()).every(part =>
      /^\s*(?:(?:private|protected|public|readonly)\s+)*[\w$]+\s*:\s*Reflector\s*$/.test(part));
    const injects = /\bextends\b/.test(body.slice(0, body.indexOf('{'))) || /@Inject(?!able\b)\w*\(/.test(body) ||
      /\bconstructor\s*\(\s*[^)\s]/.test(body) && !onlyReflector;
    return injects ? 'maybe' : false;
  }

  // The text of a class from its declaration line to its closing brace (strings and comments ignored), or undefined.
  private classBody(lines: readonly string[], from: number) {
    let depth = 0;
    let opened = false;
    for (let current = from; current <= Math.min(lines.length, from + 2000); current++) {
      const code = lines[current - 1].replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""').replace(/\/\/.*$/, '');
      for (const char of code) {
        if (char === '{') { depth++; opened = true; }
        else if (char === '}') depth--;
      }
      if (opened && depth <= 0) return lines.slice(from - 1, current).join('\n');
    }
    return undefined;
  }

  // Two consecutive rows: same line -> source column order; Gin rows of one tier in one file -> line order; FastAPI
  // `add_middleware` on one receiver -> last added runs first.
  private pair(before: Layer, layer: Layer) {
    if (before.file === layer.file && before.line === layer.line && before.kind === layer.kind && before.name !== layer.name) {
      const statement = this.statement(layer.file, layer.line);
      const [one, two] = [this.composite(before, statement), this.composite(layer, statement)];
      if (one !== two) return 'comes from another decorator than';
      const text = one ?? statement;
      const [a, b] = [column(text, last(before.name)), column(text, last(layer.name))];
      // Nest applies parameter decorators last parameter first, so argument pipes run right to left across parameters
      // (left to right within one parameter's decorator).
      const parameter = (entry: Layer) => entry.via?.map(text => /^@\w+ ([\w$]+)$/.exec(text)?.[1]).find(Boolean);
      const crossing = this.framework === 'nestjs' && layer.scope === 'param' && before.scope === 'param';
      if (crossing && (!parameter(before) || !parameter(layer))) return 'has no parameter to order against';
      const reversed = crossing && parameter(before) !== parameter(layer);
      if (a >= 0 && b >= 0 && (reversed ? b > a : b < a)) return reversed ? 'is a later parameter than' : 'is written before';
    }
    // Rows on different lines of one formatter-split call, signature or array (`@UseGuards(\n A,\n B)` elements,
    // `providers: [\n {...},\n {...}]`, `dependencies=[\n Depends(a),\n Depends(b)]`, Nest parameters on their own
    // lines): written order, except Nest argument pipes across parameters (last parameter first). Only rows of one
    // kind, scope and tier: a request-scoped provider moves after static ones regardless of where it is written.
    if (this.framework !== 'gin' && before.file === layer.file && before.line !== layer.line && before.kind === layer.kind &&
      before.scope === layer.scope && JSON.stringify(this.rank(before)) === JSON.stringify(this.rank(layer))) {
      const open = this.opener(layer.file, layer.line);
      if (open !== undefined && open === this.opener(before.file, before.line)) {
        const parameter = (entry: Layer) => entry.via?.map(text => /^@\w+ ([\w$]+)$/.exec(text)?.[1]).find(Boolean);
        const crossing = this.framework === 'nestjs' && layer.scope === 'param';
        if (crossing && (!parameter(before) || !parameter(layer))) return 'has no parameter to order against';
        const reversed = crossing && parameter(before) !== parameter(layer);
        if (reversed ? layer.line > before.line : layer.line < before.line) return reversed ? 'is a later parameter than' : 'is written before';
      }
    }
    // Nest applies the decorators above a method or class bottom-up, and each Use* call appends: rows from two different
    // decorators of one target run lower decorator first.
    if (this.framework === 'nestjs' && before.file === layer.file && before.line !== layer.line && before.kind === layer.kind &&
      before.scope === layer.scope && ['method', 'controller'].includes(layer.scope) &&
      (this.opener(layer.file, layer.line) === undefined || this.opener(layer.file, layer.line) !== this.opener(before.file, before.line)) &&
      before.line < layer.line) {
      return 'is decorated below (applied first, runs before)';
    }
    if (this.framework === 'gin') {
      // `r.Handlers = append(r.Handlers, X)` appends like Use; an index write or a prepend changes positions instead.
      const positional = (entry: Layer) => {
        const text = this.line(entry.file, entry.line);
        return /\.Handlers\b/.test(text) && !/\.Handlers\s*=\s*append\(\s*[\w$.]+\.Handlers\s*,/.test(text);
      };
      if (positional(before) || positional(layer)) return 'has its position set by a direct handler-list write, not checked against';
      if (before.file === layer.file && before.kind === layer.kind) {
        // In one function, line order; in two, the order of the calls that reach them in a function that reaches both.
        const [a, b] = [this.goFunction(before.file, before.line), this.goFunction(layer.file, layer.line)];
        const common = a === b ? undefined : this.goFunctions(layer.file).map(fn =>
          [this.goPosition(before.file, before.line, fn), this.goPosition(layer.file, layer.line, fn)]).find(([x, y]) => x !== undefined && y !== undefined);
        const [x, y] = common ?? [before.line, layer.line];
        if (y! < x!) return 'is registered before';
      }
    }
    // A route class that overrides `get_route_handler` and calls `super()` wraps its base's handler: the subclass runs
    // first.
    if (this.framework === 'fastapi' && before.kind === 'route-middleware' && layer.kind === 'route-middleware' && layer.def && before.def &&
      this.ancestors(last(layer.name), [layer.def[0], before.def[0], layer.file]).includes(last(before.name))) {
      return 'subclasses (runs outside)';
    }
    if (this.framework === 'fastapi' && before.kind === 'middleware' && layer.kind === 'middleware' && before.file === layer.file) {
      // `@app.middleware("http")` is `app.add_middleware(BaseHTTPMiddleware, ...)` at decoration time.
      const receiver = (line: number) => /^\s*@?([\w.]+)\.(?:add_middleware|middleware)\(/.exec(this.line(layer.file, line))?.[1];
      const [a, b] = [receiver(before.line), receiver(layer.line)];
      // Line order is call order only within one function body (or both at module level); a helper runs where it is
      // called.
      if (a && a === b && layer.line > before.line && this.pythonScope(layer.file, before.line) === this.pythonScope(layer.file, layer.line)) {
        return 'was added after (runs inside)';
      }
    }
    return undefined;
  }

  // Nest: the declaration of the composite decorator a row comes from, read whole, or undefined. `via @Auth` names
  // `@Auth()` built with `applyDecorators(UseGuards(A, B))`; a parameter row `@UUIDParam id` with `via @Param` names
  // `const UUIDParam = (name) => Param(name, new ParseUUIDPipe())`. The decorator must be applied on the row's statement
  // and declared once: in the row's file, or else in exactly one indexed file.
  private composite(layer: Layer, text: string): string | undefined {
    if (this.framework !== 'nestjs' || !layer.via) return undefined;
    // `consumer.apply(...stack)` with `const stack = [A, B]` declared once in the file: read with the array in place.
    if (layer.kind === 'middleware') {
      let expanded = text;
      for (const spread of text.matchAll(/\.\.\.([A-Za-z_$][\w$]*)/g)) {
        const array = this.constArray(layer.file, spread[1]);
        if (array && !/\.\.\.|\?/.test(array)) expanded = expanded.replace(spread[0], array.slice(1, -1));
      }
      return expanded === text ? undefined : expanded;
    }
    const inner = layer.via.map(entry => /^via @([\w$]+)$/.exec(entry)?.[1]).find(Boolean);
    if (!inner) return undefined;
    const name = layer.scope === 'param' ? layer.via.map(entry => /^@([\w$]+) [\w$]+$/.exec(entry)?.[1]).find(Boolean) : inner;
    if (!name || name === inner && layer.scope === 'param' || !new RegExp(`@${escape(name)}\\(`).test(text)) return undefined;
    const declaration = new RegExp(`^\\s*(?:export\\s+)?(?:(?:async\\s+)?function\\s*${escape(name)}\\s*[(<]|(?:const|let|var)\\s+${escape(name)}\\s*(?::[^=]*)?=)`);
    const find = (file: string) => this.lines(file).lines.flatMap((line, position) => declaration.test(line) ? [{ file, line: position + 1 }] : []);
    let found = find(layer.file);
    if (!found.length) {
      found = Object.keys(this.input.files).filter(file => file !== layer.file && /\.[cm]?[jt]sx?$/.test(file)).flatMap(file => {
        if (this.input.expired()) throw new Unproven('timed out');
        return this.lines(file).lines.some(line => line.includes(name)) ? find(file) : [];
      });
    }
    if (found.length !== 1) return undefined;
    const [{ file, line }] = found;
    const { lines } = this.lines(file);
    const first = lines[line - 1];
    // A block body (`function Auth() { return applyDecorators(...) }`, `=> {`), or an expression body over its parentheses.
    const body = /\{\s*$|\)\s*\{|=>\s*\{/.test(first) ? this.classBody(lines, line) :
      /=>\s*$/.test(first) && line < lines.length ? first + '\n' + this.statement(file, line + 1) : this.statement(file, line);
    // Only a declarative body: no branch, loop or ternary, and no decorator applied by hand (`UseGuards(A)(target, key)`,
    // `createParamDecorator(fn)()`), whose target this reading does not check.
    const code = body?.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""').replace(/\/\/.*$/gm, '');
    if (!code || /\b(?:if|else|switch|case|for|while|do|try|catch)\b|&&|\|\||\?\?|\s\?\s|\)\s*\(/.test(code)) return undefined;
    return body;
  }

  // FastAPI: the function whose parameter a `param` dependency is (the last step of its `via` trail).
  private owner(layer: Layer) {
    const trail = layer.via?.find(entry => entry.startsWith('via '))?.slice(4);
    const step = trail?.slice(trail.lastIndexOf(' > ') + 1).replace(/^> /, '');
    return step?.includes('.') ? step.slice(0, step.lastIndexOf('.')).trim() : undefined;
  }

  // FastAPI: a dependency used through an instance (`Security(api_key_header)`) whose def line binds that instance to
  // the row's class (`api_key_header = APIKeyHeader(...)`). The instance name, or undefined.
  private instance(layer: Layer, text?: string) {
    if (this.framework === 'gin') return text === undefined ? undefined : this.localBinding(layer, text, name => new RegExp(`(?:^|[^\\w$.])${escape(name)}(?![\\w$(])`));
    if (this.framework !== 'fastapi' || layer.kind !== 'dependency' || !layer.def) return undefined;
    const used = (name: string) => new RegExp(`\\b(?:Depends|Security)\\(\\s*${escape(name)}(?![\\w$])`);
    const bound = new RegExp(`^\\s*([A-Za-z_]\\w*)\\s*(?::[^=]*)?=\\s*(?:[\\w.]+\\.)?${escape(last(layer.name))}\\s*\\(`)
      .exec(this.line(layer.def[0], layer.def[1]))?.[1];
    if (bound && (text === undefined || used(bound).test(text))) return bound;
    // `require_admin = RoleChecker()` in the row's file, used as `Depends(require_admin)` on the row's statement.
    return text === undefined ? undefined : this.localBinding(layer, text, used);
  }

  // A variable the row's statement uses (`Use(authMiddleware)`, `Depends(require_admin)`) that the row's file assigns
  // exactly once (any assignment form counts), earlier in the row's own function or scope, from a call of the row's name
  // (`authMiddleware := AuthInit()`, `require_admin = RoleChecker()`). A parameter of the same name is another variable,
  // so the assignment must share the row's scope.
  private localBinding(layer: Layer, text: string, used: (name: string) => RegExp) {
    const name = escape(last(layer.name));
    const { lines } = this.lines(layer.file);
    const scope = (line: number) => this.framework === 'gin' ? this.goFunction(layer.file, line) ?? 0 : this.pythonScope(layer.file, line);
    const own = scope(layer.line);
    for (const variable of new Set(text.match(/[A-Za-z_]\w*/g) ?? [])) {
      if (!used(variable).test(text)) continue;
      const target = escape(variable);
      const assignment = new RegExp(`^\\s*(?:var\\s+)?(?:[\\w$]+\\s*,\\s*)*${target}\\b[^=\\n]*?(?::=|=(?!=))\\s*(.*)$`);
      const assigned = lines.flatMap((line, position) => {
        const match = assignment.exec(line) ?? (new RegExp(`^\\s*var\\s+${target}\\b`).test(line) ? [line, ''] : undefined);
        return match ? [{ line: position + 1, value: match[1] }] : [];
      });
      if (assigned.length !== 1) continue;
      const [{ line, value }] = assigned;
      if (line < layer.line && scope(line) === own && new RegExp(`^(?:[\\w.]+\\.)?${name}\\s*\\(`).test(value)) return variable;
    }
    return undefined;
  }


  // FastAPI: the row names the route class that declares `get_route_handler` (its def), and the `route_class=X` on the
  // row's statement names a class that inherits from it (`class X(Base)`, one declaration per class in the row's or the
  // def's file).
  private routeSubclass(layer: Layer, text: string) {
    if (this.framework !== 'fastapi' || layer.kind !== 'route-middleware' || !layer.def) return false;
    const named = layer.via?.map(entry => routeClass.test(entry) ? last(entry.slice(entry.indexOf('=') + 1)) : undefined).find(Boolean);
    if (!named || named === last(layer.name) || !new RegExp(`\\broute_class(?:_override)?\\s*=\\s*(?:[\\w.]+\\.)?${escape(named)}(?![\\w$])`).test(text)) return false;
    return this.ancestors(named, [layer.file, layer.def[0]]).includes(last(layer.name));
  }

  // The classes a Python class inherits from, nearest first, following single bases while each class is declared once
  // in `files`.
  private ancestors(name: string, files: readonly string[]) {
    const found: string[] = [];
    let current = name;
    for (let step = 0; step < 8; step++) {
      const declaration = new RegExp(`^\\s*class\\s+${escape(current)}\\s*\\(([^)]*)\\)\\s*:`);
      const declared = [...new Set(files)].flatMap(file => this.lines(file).lines.flatMap(line => declaration.exec(line)?.[1] ?? []));
      if (declared.length !== 1) break;
      const bases = declared[0].split(',').map(base => last(base.trim())).filter(Boolean);
      found.push(...bases);
      if (bases.length !== 1) break;
      current = bases[0];
    }
    return found;
  }

  // FastAPI `@app.middleware("http")` on the row's line decorates the function the row names (its def).
  private decoratedMiddleware(layer: Layer, text: string) {
    if (this.framework !== 'fastapi' || layer.kind !== 'middleware' || !layer.def || layer.def[0] !== layer.file) return false;
    if (!/^\s*@[\w.]+\.middleware\(\s*(?:middleware_type\s*=\s*)?["']http["']\s*,?\s*\)\s*(?:#.*)?$/.test(text)) return false;
    const line = layer.def[1];
    return line > layer.line && new RegExp(`^\\s*(?:async\\s+)?def\\s+${escape(last(layer.name))}\\s*\\(`).test(this.line(layer.file, line)) &&
      this.decoratorRun(layer.file, layer.line, line);
  }

  // Where the endpoint's registration runs: its route call, then each call on its `# registered via` trail.
  private registrations(): Site[] {
    const hops = (this.endpoint.notes ?? []).filter(note => note.startsWith('# registered via: '))
      .flatMap(note => note.slice('# registered via: '.length).split(' > '))
      .map(hop => /^.* at (\S+):(\d+)$/.exec(hop)).filter(located => !!located)
      .map(located => ({ file: located[1], line: Number(located[2]) }));
    return [this.endpoint.site, ...hops];
  }

  // Where a Gin row at `line` takes effect inside the function declared at `fn`: its own line when it is in `fn`, or the
  // first line in `fn` that calls the function holding it.
  private goPosition(file: string, line: number, fn: number) {
    const own = this.goFunction(file, line);
    if (own === undefined) return undefined;
    if (own === fn) return line;
    const name = /^func\s+(?:\([^)]*\)\s*)?([\w$]+)/.exec(this.line(file, own))?.[1];
    if (!name) return undefined;
    const call = new RegExp(`(?:^|[^\\w$])${escape(name)}\\s*\\(`);
    const { lines } = this.lines(file);
    for (let current = fn + 1; current <= lines.length && !/^(?:\}|func\b)/.test(lines[current - 1]); current++) {
      if (call.test(lines[current - 1].replace(/\/\/.*$/, ''))) return current;
    }
    return undefined;
  }

  private goFunctions(file: string) {
    return this.lines(file).lines.flatMap((text, position) => /^func\b/.test(text) ? [position + 1] : []);
  }

  // The line of the enclosing Python `def`/`class`, or 0 at module level.
  private pythonScope(file: string, line: number) {
    let indent = /^\s*/.exec(this.line(file, line))![0].length;
    for (let current = line - 1; current >= 1 && indent > 0; current--) {
      const text = this.line(file, current);
      if (!text.trim() || /^\s*#/.test(text)) continue;
      const own = /^\s*/.exec(text)![0].length;
      if (own >= indent) continue;
      if (/^\s*(?:async\s+)?def\b|^\s*class\b/.test(text)) return current;
      indent = own;
    }
    return 0;
  }

  // The line of the top-level Go `func` declaration that encloses `line`, or undefined above the first one.
  private goFunction(file: string, line: number) {
    for (let current = line; current >= 1; current--) {
      const text = this.line(file, current);
      if (/^func\b/.test(text)) return current;
      if (current < line && /^\}/.test(text)) return undefined;
    }
    return undefined;
  }

  // The source of the call or decorator that starts on `line`, through the line that closes its parentheses and
  // square brackets (formatters split long calls across lines). Lines are joined with '\n', so columns still order
  // tokens. One line when the brackets do not close within 40 lines.
  // A line that opens an object literal (`{` of a Nest provider in a `providers: [...]` array) reads through its
  // closing brace.
  private statement(file: string, line: number) {
    const { lines } = this.lines(file);
    let text = this.line(file, line);
    const pairs = /^\s*\{/.test(text) ? '()[]{}' : '()[]';
    let depth = this.depth(file, text, pairs);
    for (let current = line + 1; depth > 0 && current <= Math.min(lines.length, line + 40); current++) {
      text += '\n' + lines[current - 1];
      depth += this.depth(file, lines[current - 1], pairs);
    }
    return depth === 0 ? text : this.line(file, line);
  }

  // The object literal that starts at the first `{` on `line`, through its closing brace (40 lines at most).
  private object(file: string, line: number) {
    const first = this.line(file, line);
    const start = first.indexOf('{');
    if (start < 0) return undefined;
    const { lines } = this.lines(file);
    let text = first.slice(start);
    let depth = this.depth(file, text, '{}');
    for (let current = line + 1; depth > 0 && current <= Math.min(lines.length, line + 40); current++) {
      text += '\n' + lines[current - 1];
      depth += this.depth(file, lines[current - 1], '{}');
    }
    if (depth > 0) return undefined;
    // Cut after the brace that closes the object.
    let level = 0;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (char === '"' || char === "'" || char === '`') {
        const close = text.indexOf(char, i + 1);
        if (close < 0) break;
        i = close;
      } else if (char === '{') level++;
      else if (char === '}' && --level === 0) return text.slice(0, i + 1);
    }
    return undefined;
  }

  // The line of the nearest `(` or `[` opened above `line` and still open on it (the call, signature or array the
  // line is an element of), within 40 lines.
  private opener(file: string, line: number) {
    let depth = 0;
    for (let current = line - 1; current >= Math.max(1, line - 40); current--) {
      depth += this.depth(file, this.line(file, current), '()[]');
      if (depth > 0) return current;
    }
    return undefined;
  }

  // ---- source shape helpers (string- and comment-aware bracket depth) ----

  private depth(file: string, text: string, pairs = '()') {
    const python = file.endsWith('.py');
    let delta = 0;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (char === '"' || char === "'" || char === '`') {
        const close = text.indexOf(char, i + 1);
        if (close < 0) break;
        i = close;
      } else if (python ? char === '#' : char === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) break;
      else if (pairs.includes(char)) delta += pairs.indexOf(char) % 2 === 0 ? 1 : -1;
    }
    return delta;
  }

  // `line` lies inside the parenthesised construct that starts on `start` (a call or a signature).
  private within(file: string, start: number, line: number) {
    if (line < start) return false;
    let depth = 0;
    let opened = false;
    for (let current = start; current <= line; current++) {
      if (current > start && opened && depth <= 0) return false;
      const text = this.line(file, current);
      if (/\(/.test(text)) opened = true;
      depth += this.depth(file, text);
    }
    return opened;
  }

  // Every line from `from` up to (not including) `to` is a decorator, its continuation, a comment or blank.
  private decoratorRun(file: string, from: number, to: number) {
    let depth = 0;
    for (let current = from; current < to; current++) {
      const text = this.line(file, current);
      const trimmed = text.trim();
      if (depth <= 0 && trimmed && !/^(?:@|\/\/|\/\*|\*|#)/.test(trimmed)) return false;
      depth += this.depth(file, text);
      if (depth < 0) return false;
    }
    return depth === 0;
  }

  // The line of the nearest class declaration above the handler, or on its own line before it (`class X { @Get() m() {} }`).
  private classAbove(handler: BackendEndpoint['handler']) {
    const own = this.line(handler.file, handler.line);
    const declared = own.search(new RegExp(`(?:^|[^\\w$.])${escape(last(handler.name))}\\s*\\(`));
    const keyword = own.search(/\bclass\s+\w+/);
    if (keyword >= 0 && declared > keyword) return handler.line;
    for (let current = handler.line - 1; current >= 1; current--) {
      const text = this.line(handler.file, current);
      // A comment that mentions a class (`// replaces class Legacy`) is not a declaration.
      if (/^\s*(?:\/\/|\/?\*)/.test(text)) continue;
      if (/\bclass\s+\w+/.test(text.replace(/\/\/.*$/, ''))) return current;
    }
    return undefined;
  }

  private declarationAbove(file: string, line: number, owner: string) {
    const declaration = new RegExp(`\\bdef\\s+${escape(last(owner))}\\s*\\(`);
    for (let current = line; current >= Math.max(1, line - 30); current--) {
      if (declaration.test(this.line(file, current))) return current;
    }
    return undefined;
  }
}

class Unproven extends Error {}
