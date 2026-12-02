export function joinPath(...parts: string[]) {
  return '/' + parts.flatMap(part => part.split('/')).filter(Boolean).join('/');
}

const parameter = /^(?::[\w]+|\{[\w]+\}|\[[\w]+\])$/;

export function matchPath(pattern: string, target: string, prefix = false, insensitive = false) {
  const expected = joinPath(pattern).slice(1).split('/');
  const actual = joinPath(target).slice(1).split('/');
  function match(i: number, j: number): boolean {
    for (; i < expected.length; i++, j++) {
      const part = expected[i];
      if (part === '<?>' || /^\*\w*$/.test(part)) {
        return actual.slice(j).some((_, offset) => match(i + 1, j + offset)) || match(i + 1, actual.length);
      }
      if (j >= actual.length) return false;
      if (parameter.test(part)) {
        if (!actual[j]) return false;
      } else if (part !== actual[j] && !(insensitive && part.toLowerCase() === actual[j].toLowerCase())) return false;
    }
    return prefix || j === actual.length;
  }
  return match(0, 0);
}

// Starlette matches the registered path before trying a slash redirect.
export function matchStarlettePath(pattern: string, target: string) {
  const converters: Record<string, string> = {
    str: '[^/]+', int: '[0-9]+', float: '[0-9]+(?:\\.[0-9]+)?', path: '.*',
    uuid: '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
  };
  const tokens = /<\?>|\{\w+(?::(\w+))?\}/g;
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let source = '^';
  let cursor = 0;
  for (const token of pattern.matchAll(tokens)) {
    const start = token.index!;
    source += escape(pattern.slice(cursor, start));
    if (token[0] === '<?>' && source.endsWith('/')) source = source.slice(0, -1) + '(?:/.*)?';
    else source += converters[token[1] ?? 'str'] ?? converters.str;
    cursor = start + token[0].length;
  }
  return new RegExp(source + escape(pattern.slice(cursor)) + '$').test(target);
}
