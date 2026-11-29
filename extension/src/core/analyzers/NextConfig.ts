import { readFileSync } from 'node:fs';
import { Node, Project, SourceFile, SyntaxKind } from 'ts-morph';
import { nextConfig } from '../FindProject';
import type { NextUrlConfig } from './NextRouteMatch';
import { bindingOf, functionNode, returns, valueNode } from './StaticBindings';

export type NextConfig = {
  url: NextUrlConfig;
  extensions?: string[];
  rules: { kind: 'redirect' | 'rewrite'; source: string; destination: string; site: Node; conditional: boolean }[];
  issues: string[];
  rewrites?: RewriteRule[];
};

export type RewritePhase = 'beforeFiles' | 'afterFiles' | 'fallback';
export type RewriteRule = {
  phase: RewritePhase;
  source?: string;
  destination?: string;
  site: Node;
  conditional: boolean;
  external?: boolean;
  dynamicDestination?: boolean;
  customUrl?: boolean;
  withoutBasePath?: boolean;
};

export function property(object: Node | undefined, name: string) {
  const member = Node.isObjectLiteralExpression(object) ? object.getProperty(name) : undefined;
  if (Node.isPropertyAssignment(member)) return member.getInitializer();
  if (Node.isShorthandPropertyAssignment(member)) return member.getNameNode();
  return member;
}

export function textValue(node: Node | undefined) {
  const value = valueNode(node);
  return Node.isStringLiteral(value) || Node.isNoSubstitutionTemplateLiteral(value) ? value.getLiteralText() : undefined;
}

function strings(node: Node | undefined) {
  const array = valueNode(node);
  if (!Node.isArrayLiteralExpression(array)) return;
  const elements = array.getElements().map(textValue);
  if (elements.every((value): value is string => value !== undefined)) return elements;
}

export function readNextConfig(root: string, files: SourceFile[], appOnly = false): NextConfig {
  const result: NextConfig = { url: {}, rules: [], issues: [] };
  const file = nextConfig(root);
  if (!file) return result;
  const text = appOnly ? readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : undefined;
  // Skip the isolated parse when the config has no relevant settings.
  if (text !== undefined && !/\b(?:pageExtensions|basePath|i18n|trailingSlash|rewrites)\b|\\[ux]/.test(text)) return result;
  const indexedSource = text === undefined ? files.find(source => source.getFilePath() === file) : undefined;
  const source = text !== undefined ? new Project({
    useInMemoryFileSystem: true, skipLoadingLibFiles: true, compilerOptions: { allowJs: true, noResolve: true, noLib: true }
  }).createSourceFile(file, text) :
    indexedSource ??
      // Config extraction follows source initializers and still needs its
      // imports. A standalone config does not need default library declarations.
      new Project({ skipLoadingLibFiles: true, compilerOptions: { allowJs: true, noLib: true } }).addSourceFileAtPath(file);
  const parsed = parseConfig(source, result, appOnly);
  if (!indexedSource && !appOnly && parsed.libTypedUrl) {
    // The checker can resolve a property through a library type such as
    // Readonly<T> only when the library declarations are present.
    const withLib = new Project({ compilerOptions: { allowJs: true } }).addSourceFileAtPath(file);
    const fallback: NextConfig = { url: {}, rules: [], issues: [] };
    parseConfig(withLib, fallback, false);
    result.url.basePath ??= fallback.url.basePath;
    result.url.locales ??= fallback.url.locales;
    result.issues = result.issues.filter(issue =>
      !(issue === 'dynamic next.config basePath' && result.url.basePath !== undefined) &&
      !(issue === 'dynamic next.config locales' && result.url.locales !== undefined));
  }
  return result;
}

function parseConfig(source: SourceFile, result: NextConfig, appOnly: boolean) {
  const exported = source.getExportedDeclarations().get('default')?.[0] ??
    source.getStatements().flatMap(statement => {
      const expression = Node.isExpressionStatement(statement) ? statement.getExpression() : undefined;
      return Node.isBinaryExpression(expression) && expression.getOperatorToken().getKind() === SyntaxKind.EqualsToken &&
        expression.getLeft().getText() === 'module.exports' ? [expression.getRight()] : [];
    })[0];
  const configs = (input: Node | undefined, depth = 0): (Node | undefined)[] => {
    const value = valueNode(input);
    if (depth >= 10 || !value || Node.isObjectLiteralExpression(value)) return [value];
    if (Node.isConditionalExpression(value)) return [
      ...configs(value.getWhenTrue(), depth + 1), ...configs(value.getWhenFalse(), depth + 1)
    ];
    if (Node.isCallExpression(value)) {
      const callee = value.getExpression();
      const index = Node.isPropertyAccessExpression(callee) && callee.getName() === 'reduce' ? 1 : 0;
      return configs(value.getArguments()[index], depth + 1);
    }
    const returned = returns(functionNode(value)?.getBody());
    return returned.length ? returned.flatMap(entry => configs(entry, depth + 1)) : [value];
  };
  const variants = [...new Set(configs(exported))];
  const config = variants.find(Node.isObjectLiteralExpression);
  // A wrapper can still change settings, even when its base is identifiable.
  if (valueNode(exported) !== config) result.issues.push('dynamic next.config');
  const rewriteMembers = [...new Set(variants.map(variant => property(variant, 'rewrites')))];
  for (const member of rewriteMembers) if (member) {
    (result.rewrites ??= []).push(...readRewrites(member).map(rule => rewriteMembers.length > 1 ?
      { ...rule, conditional: true } : rule));
  }
  if (!config) {
    if (/\brewrites\b/.test(source.getFullText())) result.rewrites = [{ phase: 'beforeFiles', site: exported ?? source, conditional: true }];
    return { libTypedUrl: false };
  }
  if (config.getProperties().some(Node.isSpreadAssignment)) result.issues.push('next.config spreads unresolved');
  const extensions = property(config, 'pageExtensions');
  const basePath = property(config, 'basePath');
  const i18n = property(config, 'i18n');
  const trailingSlash = valueNode(property(config, 'trailingSlash'));
  result.extensions = strings(extensions);
  result.url.basePath = textValue(basePath);
  const localeValues = property(valueNode(i18n), 'locales');
  result.url.locales = strings(localeValues);
  if (trailingSlash?.getKind() === SyntaxKind.TrueKeyword || trailingSlash?.getKind() === SyntaxKind.FalseKeyword) {
    result.url.trailingSlash = trailingSlash.getKind() === SyntaxKind.TrueKeyword;
  }
  if (extensions && !result.extensions) result.issues.push('dynamic next.config pageExtensions');
  if (basePath && result.url.basePath === undefined) result.issues.push('dynamic next.config basePath');
  if (i18n && !result.url.locales) result.issues.push('dynamic next.config locales');
  if (trailingSlash && result.url.trailingSlash === undefined) result.issues.push('dynamic next.config trailingSlash');
  if (appOnly) return { libTypedUrl: false };
  for (const { source, destination, dynamicDestination, site, conditional } of result.rewrites ?? []) {
    if (source && destination && !dynamicDestination && !/(?:^|\/):\w+/.test(destination)) {
      result.rules.push({ kind: 'rewrite', source, destination, site, conditional });
    }
  }
  const body = functionNode(property(config, 'redirects'))?.getBody();
  if (property(config, 'redirects')) {
    const returned = returns(body);
    if (returned.length !== 1 || !Node.isArrayLiteralExpression(returned[0])) {
      result.issues.push('dynamic next.config redirects');
    } else for (const row of returned[0].getElements()) {
      const source = textValue(property(row, 'source'));
      const destination = textValue(property(row, 'destination'));
      if (source && destination && !/(?:^|\/):[\w]+/.test(destination)) {
        result.rules.push({ kind: 'redirect', source, destination, site: row,
          conditional: !!(property(row, 'has') || property(row, 'missing')) });
      } else result.issues.push('dynamic next.config redirects');
    }
  }
  const unresolvedProperty = (node: Node | undefined) => {
    const value = valueNode(node);
    return Node.isPropertyAccessExpression(value) && Node.isVariableDeclaration(
      value.getExpression().getSymbol()?.getDeclarations()[0]);
  };
  return { libTypedUrl: result.url.basePath === undefined && unresolvedProperty(basePath) ||
    !result.url.locales && (unresolvedProperty(i18n) || unresolvedProperty(localeValues)) };
}


function rewriteProperty(row: Node | undefined, name: string, depth = 0): Node | undefined {
  const value = valueNode(row);
  if (depth > 16 || !Node.isObjectLiteralExpression(value)) return;
  const own = value.getProperty(name);
  for (const entry of value.getProperties().reverse()) {
    if (entry === own) return property(value, name);
    if (Node.isSpreadAssignment(entry)) {
      const spread = valueNode(entry.getExpression());
      if (!Node.isObjectLiteralExpression(spread)) return;
      const inherited = rewriteProperty(spread, name, depth + 1);
      if (inherited) return inherited;
    }
  }
}

function readRewrites(member: Node): RewriteRule[] {
  const body = functionNode(member)?.getBody();
  const returned = returns(body);
  const rules: RewriteRule[] = [];
  const unknown = (site: Node, phase: RewritePhase = 'beforeFiles') => { rules.push({ site, phase, conditional: true }); };
  const destinationPrefix = (node: Node | undefined): string | undefined => {
    const value = valueNode(node);
    if (Node.isTemplateExpression(value)) return value.getHead().getLiteralText();
    if (Node.isBinaryExpression(value) && value.getOperatorToken().getKind() === SyntaxKind.PlusToken) {
      return textValue(value.getLeft()) ?? destinationPrefix(value.getLeft()) ?? '';
    }
  };
  const addRow = (input: Node, phase: RewritePhase, conditional: boolean) => {
    const row = valueNode(input);
    const source = textValue(rewriteProperty(row, 'source')) || undefined;
    const target = rewriteProperty(row, 'destination');
    const destination = textValue(target) || undefined;
    const prefix = destination ?? destinationPrefix(target);
    const external = prefix !== undefined && (!prefix.startsWith('/') || prefix.startsWith('//'));
    const basePath = valueNode(rewriteProperty(row, 'basePath'));
    rules.push({ source, destination: external ? undefined : prefix, external, dynamicDestination: !destination,
      phase, site: input,
      conditional: conditional || !destination && !external || !!(rewriteProperty(row, 'has') || rewriteProperty(row, 'missing')) ||
        !Node.isObjectLiteralExpression(row) || row.getProperties().some(Node.isSpreadAssignment),
      customUrl: !!(basePath || rewriteProperty(row, 'locale')), withoutBasePath: Node.isFalseLiteral(basePath) || undefined });
  };
  const consumed = new Set<Node>();
  const lists = new Map<Node, { phases: Set<RewritePhase>; rules: Set<RewriteRule> }>();
  const read = (input: Node, phase: RewritePhase, conditional: boolean, depth: number) => {
    if (depth > 16) return unknown(input, phase);
    if (Node.isParenthesizedExpression(input) || Node.isAsExpression(input) || Node.isSatisfiesExpression(input) ||
        Node.isTypeAssertion(input) || Node.isNonNullExpression(input)) {
      return read(input.getExpression(), phase, conditional, depth + 1);
    }
    if (Node.isIdentifier(input)) {
      const parent = input.getParent();
      const declaration = Node.isShorthandPropertyAssignment(parent) ?
        parent.getValueSymbol()?.getDeclarations()[0] : bindingOf(input);
      const kind = Node.isVariableDeclaration(declaration) && declaration.getVariableStatement()?.getDeclarationKind();
      const initializer = (kind === 'const' || kind === 'let') &&
        Node.isVariableDeclaration(declaration) && declaration.getInitializer();
      if (declaration && initializer) {
        const list = lists.get(declaration) ?? { phases: new Set<RewritePhase>(), rules: new Set<RewriteRule>() };
        list.phases.add(phase);
        lists.set(declaration, list);
        consumed.add(input);
        const start = rules.length;
        read(initializer, phase, conditional, depth + 1);
        for (let i = start; i < rules.length; i++) list.rules.add(rules[i]);
        return;
      }
    }
    const value = valueNode(input);
    if (Node.isConditionalExpression(value)) {
      read(value.getWhenTrue(), phase, true, depth + 1);
      read(value.getWhenFalse(), phase, true, depth + 1);
    } else if (Node.isArrayLiteralExpression(value)) {
      for (const row of value.getElements()) {
        if (Node.isSpreadElement(row)) read(row.getExpression(), phase, conditional, depth + 1);
        else addRow(row, phase, conditional);
      }
    } else unknown(input, phase);
  };
  if (!returned.length) unknown(member);
  const readReturn = (entry: Node, conditional: boolean, depth = 0) => {
    const value = valueNode(entry);
    if (depth > 16) return unknown(entry);
    if (Node.isConditionalExpression(value)) {
      readReturn(value.getWhenTrue(), true, depth + 1);
      readReturn(value.getWhenFalse(), true, depth + 1);
    } else if (Node.isObjectLiteralExpression(value)) {
      if (value.getProperties().some(Node.isSpreadAssignment)) unknown(entry);
      for (const phase of ['beforeFiles', 'afterFiles', 'fallback'] as const) {
        const list = property(value, phase);
        if (list) read(list, phase, conditional, 0);
      }
    } else if (Node.isArrayLiteralExpression(value) ||
        Node.isVariableDeclaration(value) && Node.isArrayLiteralExpression(valueNode(value.getInitializer()))) {
      read(entry, 'afterFiles', conditional, 0);
    } else unknown(entry);
  };
  for (const entry of returned) readReturn(entry, returned.length > 1 ||
    Node.isBlock(body) && entry.getParent()?.getParent() !== body);
  // Track additions to returned arrays, including pushes in environment guards.
  // Other writes or escapes can change the list in ways this scan cannot resolve.
  if (lists.size && body) {
    const names = new Set([...lists.keys()].flatMap(node => Node.isVariableDeclaration(node) ? [node.getName()] : []));
    const invalidate = (list: { rules: Set<RewriteRule> }, site: Node, phase: RewritePhase) => {
      for (const rule of list.rules) if (rule.phase === phase) rule.conditional = true;
      unknown(site, phase);
    };
    for (const [declaration, list] of lists) {
      if (!declaration.getAncestors().includes(body)) {
        for (const phase of list.phases) invalidate(list, declaration, phase);
      }
    }
    body.forEachDescendant(node => {
      if (!Node.isIdentifier(node) || !names.has(node.getText()) || consumed.has(node)) return;
      const declaration = bindingOf(node);
      const list = declaration && lists.get(declaration);
      if (!list || Node.isVariableDeclaration(declaration) && declaration.getNameNode() === node) return;
      const access = node.getParent();
      const call = access?.getParent();
      if (Node.isPropertyAccessExpression(access) && access.getExpression() === node && access.getName() === 'length') {
        const operator = Node.isBinaryExpression(call) && call.getLeft() === access && call.getOperatorToken().getKind();
        const assignment = operator !== false && operator >= SyntaxKind.FirstAssignment && operator <= SyntaxKind.LastAssignment;
        const unary = (Node.isPostfixUnaryExpression(call) || Node.isPrefixUnaryExpression(call)) && call.getOperatorToken();
        if (!assignment && unary !== SyntaxKind.PlusPlusToken && unary !== SyntaxKind.MinusMinusToken && !Node.isDeleteExpression(call)) return;
      }
      for (const phase of list.phases) {
        if (Node.isPropertyAccessExpression(access) && access.getExpression() === node &&
            access.getName() === 'push' && Node.isCallExpression(call) && call.getExpression() === access) {
          for (const arg of call.getArguments()) {
            addRow(arg, phase, true);
            list.rules.add(rules[rules.length - 1]);
          }
        } else invalidate(list, node, phase);
      }
    });
  }
  return rules;
}
