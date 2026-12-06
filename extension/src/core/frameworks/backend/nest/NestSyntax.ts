import { Node, SyntaxKind, ts, type Expression, type Project } from 'ts-morph';
import { RunEnv } from '../RunEnv';

export function value(node: Node | undefined, seen = new Set<Node>()): Node | undefined {
  if (!node || seen.has(node)) return;
  seen.add(node);
  if (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) ||
      Node.isSatisfiesExpression(node) || Node.isNonNullExpression(node) || Node.isAwaitExpression(node)) {
    return value(node.getExpression(), seen);
  }
  if (Node.isIdentifier(node)) {
    const declaration = definition(node);
    if (Node.isVariableDeclaration(declaration) &&
        declaration.getVariableStatement()?.getDeclarationKind() === 'const') {
      return value(declaration.getInitializer(), seen);
    }
  }
  return node;
}

export function definition(node: Node | undefined) {
  const symbol = node?.getSymbol();
  return (symbol?.getAliasedSymbol() ?? symbol)?.getDeclarations()[0];
}

export function imported(node: Node | undefined, pkg: string): string | undefined {
  if (Node.isPropertyAccessExpression(node)) {
    const declaration = node.getExpression().getSymbol()?.getDeclarations()[0];
    if (Node.isNamespaceImport(declaration) && declaration.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue() === pkg) {
      return node.getName();
    }
  }
  const declaration = node?.getSymbol()?.getDeclarations()[0];
  if (Node.isImportSpecifier(declaration) && declaration.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue() === pkg) {
    return declaration.getName();
  }
}

export function prop(node: Node | undefined, key: string): Node | undefined {
  if (!Node.isObjectLiteralExpression(node)) return;
  const field = node.getProperty(key);
  if (Node.isPropertyAssignment(field)) return field.getInitializer();
  if (Node.isShorthandPropertyAssignment(field)) {
    const declaration = field.getValueSymbol()?.getDeclarations()[0];
    if (Node.isVariableDeclaration(declaration) && declaration.getVariableStatement()?.getDeclarationKind() === 'const') {
      return declaration.getInitializer() ?? field;
    }
    return field;
  }
}

export function opaqueObject(node: Node) {
  return !Node.isObjectLiteralExpression(node) ||
    node.getProperties().some(field => !Node.isPropertyAssignment(field) && !Node.isShorthandPropertyAssignment(field) ||
      Node.isComputedPropertyName(field.getNameNode()));
}

export function literal(node: Node | undefined): string | undefined {
  const resolved = value(node);
  if (Node.isStringLiteral(resolved) || Node.isNoSubstitutionTemplateLiteral(resolved)) return resolved.getLiteralText();
}

// The run configuration of the project analyzeNest reads (see RunEnv), fresh for each analysis.
const runEnvs = new WeakMap<Project, RunEnv>();
export function readRunEnv(project: Project, root: string) {
  runEnvs.set(project, new RunEnv(root));
}

// Whether a run script, env file or container definition of the project may set the environment variable `name` that
// `node` reads: then it cannot be assumed unset.
export function runSets(name: string, node: Node) {
  return runEnvs.get(node.getProject())?.sets(name, node.getSourceFile().getFilePath()) ?? false;
}

// Folds an expression over process.env reads taken as unset (undefined), except those runSets says may be set: literals, `!`, `===`, `!==`, `==`, `!=`,
// `&&`, `||`, `??` and `?:`. `assumed` receives each env read the result depends on. With `config` (the keys a
// configuration source may set), `ConfigService.get('KEY')` without a default argument is unset unless config has KEY.
export function envValue(node: Node | undefined, assumed: (name: string, node: Node) => void,
  config?: ReadonlySet<string>): { value: unknown } | undefined {
  const resolved = value(node);
  if (config && Node.isCallExpression(resolved)) {
    const access = member(resolved.getExpression());
    const [key, ...rest] = resolved.getArguments();
    const name = literal(key);
    if (access?.getName() !== 'get' || name === undefined || rest.length || config.has(name) || runSets(name, resolved) ||
      !configService(access.getExpression())) return;
    assumed(name, resolved);
    return { value: undefined };
  }
  const text = literal(resolved);
  if (text !== undefined) return { value: text };
  if (Node.isNumericLiteral(resolved)) return { value: resolved.getLiteralValue() };
  if (Node.isTrueLiteral(resolved) || Node.isFalseLiteral(resolved)) return { value: Node.isTrueLiteral(resolved) };
  if (Node.isNullLiteral(resolved)) return { value: null };
  if (Node.isIdentifier(resolved) && resolved.getText() === 'undefined' && !definition(resolved)) return { value: undefined };
  if (Node.isPropertyAccessExpression(resolved) || Node.isElementAccessExpression(resolved)) {
    const env = resolved.getExpression();
    const name = Node.isPropertyAccessExpression(resolved) ? resolved.getName() : literal(resolved.getArgumentExpression());
    if (!name || !Node.isPropertyAccessExpression(env) || env.getName() !== 'env' || env.getExpression().getText() !== 'process' ||
      runSets(name, resolved)) return;
    assumed(name, resolved);
    return { value: undefined };
  }
  if (Node.isPrefixUnaryExpression(resolved) && resolved.getOperatorToken() === SyntaxKind.ExclamationToken) {
    const operand = envValue(resolved.getOperand(), assumed, config);
    return operand && { value: !operand.value };
  }
  if (Node.isConditionalExpression(resolved)) {
    const test = envValue(resolved.getCondition(), assumed, config);
    return test && envValue(test.value ? resolved.getWhenTrue() : resolved.getWhenFalse(), assumed, config);
  }
  if (!Node.isBinaryExpression(resolved)) return;
  const left = envValue(resolved.getLeft(), assumed, config);
  if (!left) return;
  const operator = resolved.getOperatorToken().getKind();
  if (operator === SyntaxKind.AmpersandAmpersandToken) return left.value ? envValue(resolved.getRight(), assumed, config) : left;
  if (operator === SyntaxKind.BarBarToken) return left.value ? left : envValue(resolved.getRight(), assumed, config);
  if (operator === SyntaxKind.QuestionQuestionToken) return left.value != null ? left : envValue(resolved.getRight(), assumed, config);
  const right = envValue(resolved.getRight(), assumed, config);
  if (!right) return;
  if (operator === SyntaxKind.EqualsEqualsEqualsToken) return { value: left.value === right.value };
  if (operator === SyntaxKind.ExclamationEqualsEqualsToken) return { value: left.value !== right.value };
  if (operator === SyntaxKind.EqualsEqualsToken) return { value: left.value == right.value };
  if (operator === SyntaxKind.ExclamationEqualsToken) return { value: left.value != right.value };
}

// A ConfigService from @nestjs/config: `app.get(ConfigService)`, or a variable, parameter or property typed ConfigService.
function configService(node: Node): boolean {
  const resolved = value(node);
  if (Node.isCallExpression(resolved)) {
    return member(resolved.getExpression())?.getName() === 'get' && imported(resolved.getArguments()[0], '@nestjs/config') === 'ConfigService';
  }
  const decl = definition(Node.isPropertyAccessExpression(resolved) ? resolved.getNameNode() : resolved);
  const type = Node.isParameterDeclaration(decl) || Node.isPropertyDeclaration(decl) || Node.isVariableDeclaration(decl) ? decl.getTypeNode() : undefined;
  return Node.isTypeReference(type) && imported(type.getTypeName(), '@nestjs/config') === 'ConfigService';
}

// Whether `node` runs at default configuration as far as the branches holding it below `boundary` go: false when an
// enclosing `if` (folded by envValue) does not take its branch, true when every enclosing branch is such an `if`
// taken, undefined otherwise (see conditional). `assumed` receives the reads a decided answer depends on.
export function atDefault(node: Node, boundary: Node, assumed: (name: string, node: Node) => void,
  config?: ReadonlySet<string>): boolean | undefined {
  const reads: [string, Node][] = [];
  let decided: boolean | undefined = true;
  for (let child = node, parent = node.getParent(); parent && parent !== boundary; child = parent, parent = parent.getParent()) {
    if (Node.isIfStatement(parent) && child !== parent.getExpression()) {
      const own: [string, Node][] = [];
      const test = envValue(parent.getExpression(), (name, site) => own.push([name, site]), config);
      if (test) reads.push(...own);
      if (test && !test.value === (child === parent.getThenStatement())) {
        decided = false;
        break;
      }
      if (!test) decided = undefined;
    } else if (conditional(child, parent.getParent()!)) decided = undefined;
  }
  if (decided !== undefined) reads.forEach(([name, site]) => assumed(name, site));
  return decided;
}

const metadataKeys = new Set(['controllers', 'imports', 'providers', 'exports']);

// True when every const a value resolves through (`providers`, `const extra = base`, spreads of an
// array literal) is only read where `allowed` says. Any other use (`providers.push(...)`,
// `providers[0] = X`, an alias, a call argument, `Object.assign(mod, ...)`) may change it out of sight.
export function unmutated(node: Node | undefined, allowed: (reference: Node) => boolean, seen = new Set<Node>()): boolean {
  while (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) || Node.isSatisfiesExpression(node) ||
         Node.isNonNullExpression(node) || Node.isAwaitExpression(node)) node = node.getExpression();
  if (Node.isArrayLiteralExpression(node)) {
    return node.getElements().every(element => !Node.isSpreadElement(element) || unmutated(element.getExpression(), listRead, seen));
  }
  if (Node.isConditionalExpression(node)) {
    return unmutated(node.getWhenTrue(), allowed, seen) && unmutated(node.getWhenFalse(), allowed, seen);
  }
  const decl = Node.isShorthandPropertyAssignment(node) ? node.getValueSymbol()?.getDeclarations()[0]
    : Node.isIdentifier(node) ? definition(node) : undefined;
  if (!Node.isVariableDeclaration(decl) || seen.has(decl)) return true;
  seen.add(decl);
  const name = decl.getNameNode();
  if (!Node.isIdentifier(name)) return false;
  if (name.findReferencesAsNodes().some(reference => reference !== name && !allowed(reference))) return false;
  return unmutated(decl.getInitializer(), allowed, seen);
}

// A metadata list read as an array element spread or as a module metadata field value, directly or as a branch of
// a conditional in that position (`...(cond ? list : [])`).
export function listRead(reference: Node) {
  let node = reference;
  let parent = reference.getParent();
  while (Node.isParenthesizedExpression(parent) || Node.isConditionalExpression(parent) && parent.getCondition() !== node) {
    node = parent;
    parent = parent.getParent();
  }
  if (Node.isSpreadElement(parent)) return Node.isArrayLiteralExpression(parent.getParent());
  if (Node.isShorthandPropertyAssignment(parent)) return metadataKeys.has(parent.getName());
  return Node.isPropertyAssignment(parent) && parent.getInitializer() === node && metadataKeys.has(parent.getName());
}

// True unless a const list or metadata object literal holding `node` (`const metadata = { controllers: [...] }`) is used
// other than as a list read or as a decorator argument (`@Module(metadata)`), so it may change out of sight.
function unmutatedContainer(node: Node): boolean {
  for (let current = node.getParent(); current; current = current.getParent()) {
    if (Node.isVariableDeclaration(current)) {
      const name = current.getNameNode();
      return Node.isIdentifier(name) && name.findReferencesAsNodes().every(reference => reference === name || listRead(reference) ||
        Node.isCallExpression(reference.getParent()) && Node.isDecorator(reference.getParent()!.getParent()));
    }
    if (!Node.isArrayLiteralExpression(current) && !Node.isObjectLiteralExpression(current) && !Node.isPropertyAssignment(current) &&
        !Node.isSpreadElement(current) && !Node.isParenthesizedExpression(current) && !Node.isAsExpression(current) &&
        !Node.isSatisfiesExpression(current)) return true;
  }
  return true;
}

// `assumed` enables spreads of a conditional on process.env reads (`...(cond ? [A] : [])`, see envValue).
export function elements(nodes: readonly Node[], unknown: (node: Node) => void, flatten = false,
  assumed?: (name: string, node: Node) => void): Node[] {
  const result: Node[] = [];
  const visit = (node: Node, active: Set<Node>, spread = Node.isSpreadElement(node)): void => {
    const resolved = value(Node.isSpreadElement(node) ? node.getExpression() : node);
    const test = spread && assumed && Node.isConditionalExpression(resolved) ? envValue(resolved.getCondition(), assumed) : undefined;
    if (test && Node.isConditionalExpression(resolved)) {
      // Only lists read nowhere else fold: one reversed, pushed to, reassigned or passed on anywhere stays unresolved.
      if (!unmutated(Node.isSpreadElement(node) ? node.getExpression() : node, listRead) || !unmutatedContainer(node)) return unknown(node);
      return visit(test.value ? resolved.getWhenTrue() : resolved.getWhenFalse(), active, true);
    }
    if (Node.isArrayLiteralExpression(resolved) && (spread || flatten)) {
      if (active.has(resolved)) return unknown(node);
      const next = new Set(active).add(resolved);
      resolved.getElements().forEach(element => visit(element, next));
    } else if (spread) unknown(node);
    else result.push(node);
  };
  nodes.forEach(node => visit(node, new Set()));
  return result;
}

export function array(node: Node | undefined, unknown: (node: Node) => void, assumed?: (name: string, node: Node) => void) {
  if (!node) return [];
  const resolved = value(node);
  if (Node.isArrayLiteralExpression(resolved)) return elements(resolved.getElements(), unknown, false, assumed);
  unknown(node);
  return [];
}

// A function body boundary. ts-morph's isFunctionLikeDeclaration leaves out function expressions
// (`process.on('x', function () { ... })`), whose returns and branches stay inside the callback.
export function functionScope(node: Node | undefined) {
  return Node.isFunctionLikeDeclaration(node) || Node.isFunctionExpression(node);
}

export function conditional(node: Node, boundary: Node) {
  for (let parent = node.getParent(); parent && parent !== boundary; parent = parent.getParent()) {
    if (functionScope(parent) || ts.isIterationStatement(parent.compilerNode, false) ||
        Node.isIfStatement(parent) || Node.isSwitchStatement(parent) || Node.isTryStatement(parent) ||
        Node.isConditionalExpression(parent) || Node.isBinaryExpression(parent) &&
        [SyntaxKind.AmpersandAmpersandToken, SyntaxKind.BarBarToken, SyntaxKind.QuestionQuestionToken].includes(parent.getOperatorToken().getKind())) return true;
  }
  return false;
}

export function member(node: Expression | undefined) {
  return Node.isPropertyAccessExpression(node) ? node : undefined;
}

export const common = (node: Node | undefined) => imported(node, '@nestjs/common');
export const core = (node: Node | undefined) => imported(node, '@nestjs/core');

export type FunctionNode = import('ts-morph').FunctionDeclaration | import('ts-morph').ArrowFunction |
  import('ts-morph').FunctionExpression;

// A local function a decorator, provider factory or helper name refers to.
export function localFunction(node: Node | undefined): FunctionNode | undefined {
  const decl = definition(node);
  if (!decl || decl.getSourceFile().isDeclarationFile() || /[\\/]node_modules[\\/]/.test(decl.getSourceFile().getFilePath())) return;
  if (Node.isFunctionDeclaration(decl)) return decl.getBody() ? decl : undefined;
  const init = Node.isVariableDeclaration(decl) && decl.getVariableStatement()?.getDeclarationKind() === 'const' ?
    value(decl.getInitializer()) : undefined;
  if (Node.isArrowFunction(init) || Node.isFunctionExpression(init)) return init;
}

// The single expression a function returns. Leading const declarations are allowed; any other
// statement (branches, loops, calls) makes the result unknown.
export function returned(fn: FunctionNode | undefined): Node | undefined {
  if (!fn || fn.isAsync() || !Node.isArrowFunction(fn) && fn.isGenerator()) return;
  const body = fn.getBody();
  if (!body) return;
  if (!Node.isBlock(body)) return body;
  const statements = body.getStatements();
  const last = statements[statements.length - 1];
  if (!Node.isReturnStatement(last) || !statements.slice(0, -1).every(statement =>
    Node.isVariableStatement(statement) && statement.getDeclarationKind() === 'const')) return;
  return last.getExpression();
}

export type Arguments = Map<Node, Node[] | undefined>;

// Binds call arguments to a function's parameters. A rest parameter takes the remaining
// arguments; an omitted parameter takes its default value, or undefined (unbound).
export function bindArguments(fn: FunctionNode, args: readonly Node[]): Arguments | undefined {
  const params: Arguments = new Map();
  const parameters = fn.getParameters();
  const spreadAt = args.findIndex(arg => Node.isSpreadElement(arg));
  for (const [index, parameter] of parameters.entries()) {
    if (spreadAt !== -1 && spreadAt <= index) return;
    if (parameter.isRestParameter()) params.set(parameter, args.slice(index));
    else {
      const initializer = parameter.getInitializer();
      params.set(parameter, args[index] ? [args[index]] : initializer ? [initializer] : undefined);
    }
  }
  return params;
}

// Replaces top-level parameter references (and spreads of a rest parameter) with the bound
// call-site arguments. Returns undefined when a referenced parameter has no bound value.
export function substitute(nodes: readonly Node[], params: Arguments | undefined): Node[] | undefined {
  if (!params?.size) return [...nodes];
  const result: Node[] = [];
  for (const node of nodes) {
    const target = Node.isSpreadElement(node) ? node.getExpression() : node;
    const decl = Node.isIdentifier(target) ? definition(target) : undefined;
    if (!decl || !params.has(decl)) {
      result.push(node);
      continue;
    }
    const bound = params.get(decl);
    const rest = Node.isParameterDeclaration(decl) && decl.isRestParameter();
    if (!bound || rest !== Node.isSpreadElement(node)) return;
    result.push(...bound);
  }
  return result;
}
