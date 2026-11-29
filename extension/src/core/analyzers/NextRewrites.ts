import { statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { RewriteIssue } from '../../mcp/Index';
import type { RouteNode } from '../types/GraphTypes';
import type { NextConfig, RewriteRule } from './NextConfig';
import { compileMiddlewareMatcher, matchNextRoutePatterns, matchNextRoutes, normalizeNextUrl, routeSegments, segmentRank } from './NextRouteMatch';
import { startLine } from './SourceLines';

const local = (url: string) => url.startsWith('/') && !url.startsWith('//');
const parameter = /^:(\w+)([?*+]?)$/;
const literal = /^[\w.%~-]+$/;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A destination may use a literal prefix even when its remaining syntax is
// unsupported. Keep the uncertainty within that prefix where possible.
function possiblePattern(pathname: string) {
  const parts = routeSegments(pathname);
  const prefix: string[] = [];
  for (const part of parts) {
    if (!literal.test(part) && !parameter.test(part)) {
      return '/' + [...prefix, ':rest*'].join('/');
    }
    prefix.push(part);
  }
  return pathname;
}

function parts(url: string) {
  if (!local(url)) return;
  const segments = routeSegments(url.replace(/\/$/, '') || '/');
  if (segments.every(part => literal.test(part) || parameter.test(part))) return segments;
}

function compileSource(source: string | undefined) {
  const segments = source && parts(source);
  if (!segments) return;
  const names = new Map<string, string>();
  let expression = '^';
  for (const segment of segments) {
    const param = parameter.exec(segment);
    if (!param) {
      expression += '/' + escape(segment);
      continue;
    }
    const [, name, modifier] = param;
    if (names.has(name)) return;
    names.set(name, modifier);
    expression += modifier === '*' ? '(?:/([^/]+(?:/[^/]+)*))?' :
      modifier === '+' ? '/([^/]+(?:/[^/]+)*)' : modifier === '?' ? '(?:/([^/]+))?' : '/([^/]+)';
  }
  const regex = new RegExp(expression + '/?$', 'i');
  return { names, match: (url: string) => regex.exec(url) };
}

function destinationPath(url: string) {
  // A question mark in a whole parameter is a modifier. Other question
  // marks and hashes start data outside the routing pathname.
  return url.replace(/(:\w+)\?(?=\/|$)/g, '$1\0').split(/[?#]/, 1)[0].replace(/\0/g, '?');
}

function compileRule(root: string, rule: RewriteRule) {
  const { source, destination } = rule;
  const input = compileSource(source);
  const output = destination && !rule.dynamicDestination && parts(destinationPath(destination));
  const staticDestination = output && input && output.every(part => {
    const param = parameter.exec(part);
    return !param || input.names.get(param[1]) === param[2];
  }) ? output : undefined;
  const sourcePattern = source && local(source) ? possiblePattern(source) : undefined;
  const possibleSource = source && sourcePattern ? compileMiddlewareMatcher(source) ??
    (sourcePattern !== '/:rest*' ? compileMiddlewareMatcher(sourcePattern) : undefined) : undefined;
  const file = relative(root, rule.site.getSourceFile().getFilePath()).replace(/\\/g, '/');
  const line = startLine(rule.site);
  const target = rule.dynamicDestination && destination ? `unresolved destination (prefix ${destination})` :
    destination ?? 'unresolved destination';
  const detail = source || destination ? `${source ?? 'unresolved source'} → ${target}` :
    'dynamic next.config rewrites';
  const issue: RewriteIssue = { file, line, detail, pathCoverage: rule.mutation || rule.dynamicDestination && !!destination ? true : undefined };
  return { ...rule, input, staticDestination, possibleSource, issue,
    supported: !!input && !!(rule.external || staticDestination) && !rule.conditional && !rule.customUrl };
}

export function nextRewrites(root: string, config: NextConfig | undefined, routes: RouteNode[]) {
  if (!config?.rewrites?.length) return;
  const rules = config.rewrites.map(rule => compileRule(root, rule));
  const terminals = routes.filter(route => route.type === 'page' || route.type === 'api');
  if (!rules.some(rule => !rule.external || rule.supported &&
      terminals.some(route => rule.possibleSource && rule.possibleSource(route.path) !== 'no'))) return;
  const staticRoutes = terminals.filter(route => routeSegments(route.path).every(part => segmentRank(part) === '3'));
  const urlConfig = { locales: config.url.locales };
  const matches = (url: string, candidates = terminals) => {
    const pathname = normalizeNextUrl(url, urlConfig);
    const eligible = pathname === url ? candidates : candidates.filter(route => route.type !== 'api');
    return matchNextRoutes(url, eligible, route => route.path, urlConfig);
  };
  const issues = new Map<string, RewriteIssue[]>();
  const reported = new Set<RewriteIssue>();
  const unscoped: RewriteIssue[] = [];
  const report = (rule: ReturnType<typeof compileRule>) => {
    if (rule.external || reported.has(rule.issue)) return;
    reported.add(rule.issue);
    const destination = rule.destination && destinationPath(rule.destination);
    const dynamicPath = rule.dynamicDestination && destination === rule.destination;
    const pathname = destination && (dynamicPath ? destination + '…' : destination.replace(/\/$/, '') || '/');
    const pattern = pathname && local(pathname) ? possiblePattern(pathname) : undefined;
    const segments = pathname && parts(pathname);
    const prefix = dynamicPath && destination ? routeSegments(destination) : undefined;
    const last = prefix?.at(-1);
    const literalTail = last && prefix?.every(part => literal.test(part)) ? last : undefined;
    const scoped = segments || (pattern && (pattern !== '/:rest*' || literalTail) && parts(pattern));
    let targets: RouteNode[];
    if (pathname && segments && segments.every(part => literal.test(part))) {
      targets = matches(pathname);
    } else if (scoped) {
      // A dynamic value can finish a segment that already starts with literal
      // text. Apply that constraint even if this is the first segment.
      const candidates = literalTail && prefix ? terminals.filter(route => {
        const segments = routeSegments(route.path);
        if (segments.slice(0, prefix.length).some(part => segmentRank(part) < '2')) return true;
        const segment = segments[prefix.length - 1];
        return segment && (segmentRank(segment) !== '3' || segment.startsWith(literalTail));
      }) : terminals;
      targets = matchNextRoutePatterns(scoped, candidates, route => route.path);
    } else if (!destination && !rule.mutation && rule.possibleSource) {
      const sourceParts = rule.source && parts(rule.source);
      targets = sourceParts ? matchNextRoutePatterns(sourceParts, terminals, route => route.path) :
        terminals.filter(route => rule.possibleSource!(route.path) !== 'no');
    } else {
      const detail = rule.issue.detail + ': route coverage could not be scoped';
      if (!unscoped.some(issue => issue.file === rule.issue.file && issue.line === rule.issue.line && issue.detail === detail)) {
        unscoped.push({ ...rule.issue, detail, pathCoverage: true });
      }
      return;
    }
    for (const route of targets) {
      const reasons = issues.get(route.id) ?? [];
      if (!reasons.some(issue => issue.file === rule.issue.file && issue.line === rule.issue.line && issue.detail === rule.issue.detail)) {
        reasons.push(rule.issue);
        issues.set(route.id, reasons);
      }
    }
  };
  for (const rule of rules) if (!rule.supported) report(rule);
  const groups = (['beforeFiles', 'afterFiles', 'fallback'] as const).map(phase => rules.filter(rule => rule.phase === phase));
  const publicFiles = new Map<string, boolean>();
  const isPublic = (url: string) => {
    if (!publicFiles.has(url)) {
      let asset = url.startsWith('/_next/');
      if (!asset && !routeSegments(url).some(part => part === '.' || part === '..')) {
        try {
          asset = statSync(join(root, 'public', url), { throwIfNoEntry: false })?.isFile() ?? false;
        } catch { /* unreadable path */ }
      }
      publicFiles.set(url, asset);
    }
    return publicFiles.get(url);
  };
  type Match = { evidence: string; routes: RouteNode[]; possible: boolean };
  const resolve = (raw: string): Match | undefined => {
    if (!local(raw) || raw.includes('\\')) return;
    const { basePath } = config.url;
    const requested = raw.split(/[?#]/, 1)[0];
    const hasBase = !basePath || requested === basePath || requested.startsWith(basePath + '/');
    if (!hasBase && !rules.some(rule => rule.withoutBasePath)) return;
    let pathname = normalizeNextUrl(raw, { basePath }, true);
    if (!pathname) return;
    const dynamic = /[\0\x01]/.test(pathname);
    const matchPath = (url: string) => normalizeNextUrl(url, urlConfig);
    const hasLocale = matchPath(pathname) !== pathname;
    const unknownUrl = config.url.trailingSlash === true || config.issues.some(issue => issue === 'dynamic next.config basePath' || issue === 'dynamic next.config locales');
    const concretePattern = pathname.split('/').map(part => part.includes('\x01') ? '[[...part]]' :
      part.includes('\0') ? '[part]' : part).join('/');
    const potentiallyMatches = (rule: ReturnType<typeof compileRule>, url: string) => {
      const source = rule.customUrl ? url : matchPath(url) ?? url;
      if (!dynamic && rule.input && !rule.customUrl) return !!rule.input.match(source);
      return !!rule.possibleSource && rule.possibleSource(source, !dynamic) !== 'no';
    };
    if (!rules.some(rule => (hasBase || rule.withoutBasePath) && potentiallyMatches(rule, concretePattern))) return;
    const evidence: string[] = [];
    let blocked = false;
    let proxied = false;
    const result = (reached: RouteNode[]) => !blocked && (evidence.length || proxied) ?
      { evidence: evidence.join(' then '), routes: reached, possible: !!unscoped.length } : undefined;
    const [before, after, fallback] = groups;
    const apply = (rule: ReturnType<typeof compileRule>) => {
      if (!pathname || !hasBase && !rule.withoutBasePath) return;
      const url = rule.customUrl ? pathname : matchPath(pathname) ?? pathname;
      if (dynamic) {
        if (potentiallyMatches(rule, concretePattern)) report(rule);
        return;
      }
      const captures = rule.input?.match(url);
      if (rule.customUrl || !rule.input ? !rule.possibleSource || rule.possibleSource(url, true) === 'no' : !captures) return;
      if (rule.external && !rule.supported) return;
      if (!rule.supported || blocked || hasLocale || unknownUrl) {
        report(rule);
        blocked = true;
        return;
      }
      if (rule.external) {
        proxied = true;
        pathname = undefined;
        return;
      }
      const values = new Map([...rule.input!.names.keys()].map((name, i) => [name, captures?.[i + 1]]));
      pathname = '/' + rule.staticDestination!.flatMap(part => {
        const param = parameter.exec(part);
        const value = param ? values.get(param[1]) : part;
        return value ? [value] : [];
      }).join('/');
      evidence.push(`rewrite ${rule.issue.file}:${rule.issue.line} ${rule.issue.detail}`);
    };
    for (const rule of before) apply(rule);
    if (!pathname) return result([]);
    if (!dynamic) {
      const fixed = matches(pathname, staticRoutes);
      if (fixed.length || isPublic(pathname)) return result(fixed);
    }
    for (const rule of after) {
      const length = evidence.length;
      apply(rule);
      if (!pathname) return result([]);
      if (length === evidence.length) continue;
      const matched = matches(pathname);
      if (matched.length || isPublic(pathname)) return result(matched);
    }
    const direct = dynamic ? [] : matches(pathname);
    if (direct.length) return result(direct);
    for (const rule of fallback) {
      const length = evidence.length;
      apply(rule);
      if (!pathname) return result([]);
      if (length === evidence.length) continue;
      const matched = matches(pathname);
      if (matched.length || isPublic(pathname)) return result(matched);
    }
    return result([]);
  };
  return { resolve, issues, unscoped };
}
