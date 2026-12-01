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
