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
// Starlette 0.41.3 and earlier accept only lowercase hyphenated UUIDs.
// 0.46.2 and later also accept uppercase hex and missing hyphens.
const uuidConverters = {
  current: '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}',
  strict: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
  loose: '[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}'
};

export function matchStarlettePath(pattern: string, target: string, uuid: keyof typeof uuidConverters = 'current') {
  const converters: Record<string, string> = {
    str: '[^/]+', int: '[0-9]+', float: '[0-9]+(?:\\.[0-9]+)?', path: '.*',
    uuid: uuidConverters[uuid]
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

export function starletteUuidDependent(pattern: string, target: string) {
  return pattern.includes(':uuid}') &&
    matchStarlettePath(pattern, target, 'strict') !== matchStarlettePath(pattern, target, 'loose');
}

// Gin distinguishes a trailing slash from an empty relative path. A catch-all
// includes the separator before the remainder, including an empty remainder.
export function matchGinPath(pattern: string, target: string) {
  const expected = pattern.slice(1).split('/');
  const actual = target.slice(1).split('/');
  function match(i: number, j: number): boolean {
    if (i === expected.length) return j === actual.length;
    const segment = expected[i];
    if (segment === '<?>') {
      for (let k = j; k <= actual.length; k++) {
        if (match(i + 1, k)) return true;
      }
      return false;
    }
    if (j >= actual.length) return false;
    if (segment.startsWith('*')) return i === expected.length - 1;
    const colon = segment.indexOf(':');
    if (colon === -1 ? segment !== actual[j] :
      !actual[j].startsWith(segment.slice(0, colon)) || actual[j].length <= colon) return false;
    return match(i + 1, j + 1);
  }
  return target.startsWith('/') && match(0, 0);
}

export function compareGinPaths(left: string, right: string) {
  const rank = (segment: string) => segment === '<?>' ? -2 : segment.startsWith('*') ? -1 :
    segment.includes(':') ? segment.indexOf(':') : Number.MAX_SAFE_INTEGER;
  const a = left.split('/');
  const b = right.split('/');
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const difference = rank(b[i]) - rank(a[i]);
    if (difference) return difference;
  }
  return b.length - a.length;
}
