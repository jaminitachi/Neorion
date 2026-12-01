import type { Node } from 'web-tree-sitter';

export const field = (node: Node | null | undefined, name: string) => node?.childForFieldName(name) ?? undefined;
export const children = (node?: Node | null) => node?.namedChildren.filter(child => child.type !== 'comment') ?? [];
export const fields = (node: Node, name: string) => node.childrenForFieldName(name);

export function goString(text: string): string | undefined {
  if (text.startsWith('`')) return text.slice(1, -1).replace(/\r/g, '');
  if (!text.startsWith('"')) return;
  const escapes: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '"': '"', '\\': '\\' };
  try {
    return text.slice(1, -1).replace(/\\(?:x[\da-f]{2}|u[\da-f]{4}|U[\da-f]{8}|[0-7]{3}|.)/gi, escape => {
      const key = escape[1];
      if (key in escapes) return escapes[key];
      const octal = /^[0-7]/.test(key);
      return String.fromCodePoint(parseInt(escape.slice(octal ? 1 : 2), octal ? 8 : 16));
    });
  } catch {
    return undefined;
  }
}
