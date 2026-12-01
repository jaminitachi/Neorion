import type { Node, Tree } from 'web-tree-sitter';

export type PyNode = Node;
export type PyModule = { file: string; tree: Tree };
export const field = (node: Node | undefined, name: string) => node?.childForFieldName(name) ?? undefined;
export const children = (node: Node | undefined): Node[] => node?.namedChildren.filter(node => node.type !== 'comment') ?? [];
export const definition = (node: Node) => field(node, 'definition') ?? node;
export const nameOf = (node: Node) => field(node, 'name')?.text ?? '';
export const statements = (node: Node) => children(field(node, 'body') ?? node);
export const position = (node: Node) => node.startPosition.row + 1;
export const callee = (node: Node) => field(node, 'function');
export const argumentsOf = (node: Node) => children(field(node, 'arguments'));
export const keyword = (node: Node, name: string) =>
  field(argumentsOf(node).find(arg => arg.type === 'keyword_argument' && nameOf(arg) === name), 'value');
export const positional = (node: Node, index = 0) =>
  argumentsOf(node).filter(arg => arg.type !== 'keyword_argument' && !arg.type.endsWith('_splat'))[index];
export const callText = (node: Node) => field(node, 'arguments')?.text.replace(/\s*\r?\n\s*/g, ' ') ?? '';

export function stringLiteral(node: Node | undefined): string | undefined {
  if (node?.type !== 'string') return;
  const start = children(node)[0]?.text ?? '';
  if (!/^['"]{1,3}$/.test(start)) return;
  if (children(node).some(child => child.type === 'string_content' && child.namedChildCount)) return;
  return node.text.slice(start.length, -start.length);
}

export function unwrap(node: Node | undefined) {
  while (node && ['type', 'parenthesized_expression'].includes(node.type)) node = children(node)[0];
  return node;
}

export function* descendants(node: Node): Generator<Node> {
  yield node;
  for (const child of children(node)) {
    if (!['lambda', 'function_definition', 'class_definition', 'decorated_definition'].includes(child.type)) yield* descendants(child);
  }
}
