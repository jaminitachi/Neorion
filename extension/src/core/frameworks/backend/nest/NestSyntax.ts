import { Node, SyntaxKind, ts, type Expression } from 'ts-morph';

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

// Folds an expression over process.env reads taken as unset (undefined): literals, `!`, `===`, `!==`, `==`, `!=`,
// `&&`, `||`, `??` and `?:`. `assumed` receives each env read the result depends on.
export function envValue(node: Node | undefined, assumed: (name: string, node: Node) => void): { value: unknown } | undefined {
  const resolved = value(node);
  const text = literal(resolved);
  if (text !== undefined) return { value: text };
  if (Node.isNumericLiteral(resolved)) return { value: resolved.getLiteralValue() };
  if (Node.isTrueLiteral(resolved) || Node.isFalseLiteral(resolved)) return { value: Node.isTrueLiteral(resolved) };
  if (Node.isNullLiteral(resolved)) return { value: null };
  if (Node.isIdentifier(resolved) && resolved.getText() === 'undefined' && !definition(resolved)) return { value: undefined };
  if (Node.isPropertyAccessExpression(resolved) || Node.isElementAccessExpression(resolved)) {
    const env = resolved.getExpression();
    const name = Node.isPropertyAccessExpression(resolved) ? resolved.getName() : literal(resolved.getArgumentExpression());
    if (!name || !Node.isPropertyAccessExpression(env) || env.getName() !== 'env' || env.getExpression().getText() !== 'process') return;
    assumed(name, resolved);
    return { value: undefined };
  }
  if (Node.isPrefixUnaryExpression(resolved) && resolved.getOperatorToken() === SyntaxKind.ExclamationToken) {
    const operand = envValue(resolved.getOperand(), assumed);
    return operand && { value: !operand.value };
  }
  if (Node.isConditionalExpression(resolved)) {
    const test = envValue(resolved.getCondition(), assumed);
    return test && envValue(test.value ? resolved.getWhenTrue() : resolved.getWhenFalse(), assumed);
  }
  if (!Node.isBinaryExpression(resolved)) return;
  const left = envValue(resolved.getLeft(), assumed);
  if (!left) return;
  const operator = resolved.getOperatorToken().getKind();
  if (operator === SyntaxKind.AmpersandAmpersandToken) return left.value ? envValue(resolved.getRight(), assumed) : left;
  if (operator === SyntaxKind.BarBarToken) return left.value ? left : envValue(resolved.getRight(), assumed);
  if (operator === SyntaxKind.QuestionQuestionToken) return left.value != null ? left : envValue(resolved.getRight(), assumed);
  const right = envValue(resolved.getRight(), assumed);
  if (!right) return;
  if (operator === SyntaxKind.EqualsEqualsEqualsToken) return { value: left.value === right.value };
  if (operator === SyntaxKind.ExclamationEqualsEqualsToken) return { value: left.value !== right.value };
  if (operator === SyntaxKind.EqualsEqualsToken) return { value: left.value == right.value };
  if (operator === SyntaxKind.ExclamationEqualsToken) return { value: left.value != right.value };
}

// `assumed` enables spreads of a conditional on process.env reads (`...(cond ? [A] : [])`, see envValue).
export function elements(nodes: readonly Node[], unknown: (node: Node) => void, flatten = false,
  assumed?: (name: string, node: Node) => void): Node[] {
  const result: Node[] = [];
  const visit = (node: Node, active: Set<Node>, spread = Node.isSpreadElement(node)): void => {
    const resolved = value(Node.isSpreadElement(node) ? node.getExpression() : node);
    const test = spread && assumed && Node.isConditionalExpression(resolved) ? envValue(resolved.getCondition(), assumed) : undefined;
    if (test && Node.isConditionalExpression(resolved)) return visit(test.value ? resolved.getWhenTrue() : resolved.getWhenFalse(), active, true);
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
