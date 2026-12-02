import { join } from 'node:path';
const { Language, Parser } = require('web-tree-sitter') as typeof import('web-tree-sitter');
import type { Language as Grammar } from 'web-tree-sitter';

let runtime: Promise<void> | undefined;
const languages = new Map<string, Promise<Grammar>>();

export async function loadParser(grammar: string) {
  await (runtime ??= Parser.init({ locateFile: (name: string) => join(__dirname, name) }));
  let language = languages.get(grammar);
  if (!language) {
    language = Language.load(join(__dirname, `tree-sitter-${grammar}.wasm`));
    languages.set(grammar, language);
  }
  const parser = new Parser();
  parser.setLanguage(await language);
  return parser;
}
