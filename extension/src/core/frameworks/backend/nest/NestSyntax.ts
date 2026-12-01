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

export function elements(nodes: readonly Node[], unknown: (node: Node) => void, flatten = false): Node[] {
  const result: Node[] = [];
  const visit = (node: Node, active: Set<Node>) => {
    const spread = Node.isSpreadElement(node);
    const resolved = value(spread ? node.getExpression() : node);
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

export function array(node: Node | undefined, unknown: (node: Node) => void) {
  if (!node) return [];
  const resolved = value(node);
  if (Node.isArrayLiteralExpression(resolved)) return elements(resolved.getElements(), unknown);
  unknown(node);
  return [];
}

export function conditional(node: Node, boundary: Node) {
  for (let parent = node.getParent(); parent && parent !== boundary; parent = parent.getParent()) {
    if (Node.isFunctionLikeDeclaration(parent) || ts.isIterationStatement(parent.compilerNode, false) ||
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
