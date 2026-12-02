import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Node, SyntaxKind, type Statement } from 'ts-morph';
import { bindArguments, definition, literal, localFunction, value, type FunctionNode } from './NestSyntax';

// An environment variable whose literal fallback decided a static value.
export type EnvDefault = { name: string; fallback: string; node: Node };

const failed = Symbol('unresolved');

// Statically evaluates a module `imports:` list: array literals with spreads of const arrays and
// of local functions that build an array from const/let arrays, `push` calls and a `switch` on a
// literal or on `process.env.X || 'default'` (evaluated for the default). Anything else is
// reported through `unknown` and contributes no entries.
export function staticModules(node: Node | undefined, unknown: (node: Node) => void, defaults: EnvDefault[]): Node[] {
  if (!node) return [];
  const result = list(node, new Map(), defaults, 0);
  if (result === failed) {
    unknown(node);
    return [];
  }
  return result;
}

type Env = Map<Node, Node[]>;

function list(node: Node, env: Env, defaults: EnvDefault[], depth: number): Node[] | typeof failed {
  if (depth > 8) return failed;
  const spread = Node.isSpreadElement(node) ? node.getExpression() : node;
  const decl = Node.isIdentifier(spread) ? definition(spread) : undefined;
  if (decl && env.has(decl)) return [...env.get(decl)!];
  const resolved = value(spread);
  if (Node.isArrayLiteralExpression(resolved)) {
    const out: Node[] = [];
    for (const element of resolved.getElements()) {
      if (Node.isSpreadElement(element)) {
        const inner = list(element, env, defaults, depth + 1);
        if (inner === failed) return failed;
        out.push(...inner);
      } else out.push(element);
    }
    return out;
  }
  if (Node.isCallExpression(resolved)) {
    const fn = localFunction(resolved.getExpression());
    if (!fn || resolved.getArguments().length || fn.getParameters().length && !bindArguments(fn, [])) return failed;
    return run(fn, defaults, depth + 1);
  }
  return failed;
}

function run(fn: FunctionNode, defaults: EnvDefault[], depth: number): Node[] | typeof failed {
  if (fn.isAsync() || fn.getParameters().length) return failed;
  const body = fn.getBody();
  if (!body) return failed;
  if (!Node.isBlock(body)) return list(body, new Map(), defaults, depth);
  const env: Env = new Map();
  const found: EnvDefault[] = [];
  const outcome = execute(body.getStatements(), env, found, depth);
  if (outcome.kind !== 'return') return failed;
  defaults.push(...found);
  return outcome.value;
}

type Outcome = { kind: 'next' } | { kind: 'break' } | { kind: 'return'; value: Node[] } | { kind: 'fail' };

function execute(statements: Statement[], env: Env, defaults: EnvDefault[], depth: number): Outcome {
  for (const statement of statements) {
    const outcome = step(statement, env, defaults, depth);
    if (outcome.kind !== 'next') return outcome;
  }
  return { kind: 'next' };
}

function step(statement: Statement, env: Env, defaults: EnvDefault[], depth: number): Outcome {
  if (Node.isVariableStatement(statement)) {
    for (const decl of statement.getDeclarations()) {
      const init = decl.getInitializer();
      if (!Node.isIdentifier(decl.getNameNode())) return { kind: 'fail' };
      if (!init) continue;
      const resolved = value(init);
      if (Node.isArrayLiteralExpression(resolved) || Node.isCallExpression(resolved) && localFunction(resolved.getExpression())) {
        const entries = list(init, env, defaults, depth + 1);
        if (entries === failed) return { kind: 'fail' };
        env.set(decl, entries);
      } else if (statement.getDeclarationKind() !== 'const') return { kind: 'fail' };
    }
    return { kind: 'next' };
  }
  if (Node.isExpressionStatement(statement)) {
    const call = statement.getExpression();
    const access = Node.isCallExpression(call) ? call.getExpression() : undefined;
    const target = Node.isPropertyAccessExpression(access) ? access.getExpression() : undefined;
    const decl = Node.isIdentifier(target) ? definition(target) : undefined;
    if (!Node.isCallExpression(call) || !Node.isPropertyAccessExpression(access) || access.getName() !== 'push' ||
        !decl || !env.has(decl)) return { kind: 'fail' };
    for (const arg of call.getArguments()) {
      const entries = Node.isSpreadElement(arg) ? list(arg, env, defaults, depth + 1) : [arg];
      if (entries === failed) return { kind: 'fail' };
      env.get(decl)!.push(...entries);
    }
    return { kind: 'next' };
  }
  if (Node.isBlock(statement)) return execute(statement.getStatements(), env, defaults, depth);
  if (Node.isBreakStatement(statement)) return statement.getLabel() ? { kind: 'fail' } : { kind: 'break' };
  if (Node.isReturnStatement(statement)) {
    const expression = statement.getExpression();
    const entries = expression ? list(expression, env, defaults, depth + 1) : failed;
    return entries === failed ? { kind: 'fail' } : { kind: 'return', value: entries };
  }
  if (Node.isSwitchStatement(statement)) {
    const subject = staticString(statement.getExpression(), defaults);
    if (subject === undefined) return { kind: 'fail' };
    const clauses = statement.getClauses();
    let start = -1;
    for (const [index, clause] of clauses.entries()) {
      if (!Node.isCaseClause(clause)) continue;
      const label = staticString(clause.getExpression(), []);
      if (label === undefined) return { kind: 'fail' };
      if (label === subject && start === -1) start = index;
    }
    if (start === -1) start = clauses.findIndex(clause => Node.isDefaultClause(clause));
    if (start === -1) return { kind: 'next' };
    // Cases fall through until a break or return.
    for (const clause of clauses.slice(start)) {
      const outcome = execute(clause.getStatements(), env, defaults, depth);
      if (outcome.kind === 'break') return { kind: 'next' };
      if (outcome.kind !== 'next') return outcome;
    }
    return { kind: 'next' };
  }
  if (statement.getKind() === SyntaxKind.EmptyStatement) return { kind: 'next' };
  return { kind: 'fail' };
}

// A string known before the application runs: a literal, a const holding one, or
// `process.env.X || 'literal'` / `?? 'literal'` taken at its fallback.
function staticString(node: Node | undefined, defaults: EnvDefault[]): string | undefined {
  const text = literal(node);
  if (text !== undefined) return text;
  const resolved = value(node);
  if (!Node.isBinaryExpression(resolved) || ![SyntaxKind.BarBarToken, SyntaxKind.QuestionQuestionToken]
    .includes(resolved.getOperatorToken().getKind())) return;
  const left = value(resolved.getLeft());
  const name = Node.isPropertyAccessExpression(left) ? left.getName() :
    Node.isElementAccessExpression(left) ? literal(left.getArgumentExpression()) : undefined;
  const env = Node.isPropertyAccessExpression(left) || Node.isElementAccessExpression(left) ? left.getExpression() : undefined;
  const fallback = literal(resolved.getRight());
  if (!name || fallback === undefined || !Node.isPropertyAccessExpression(env) || env.getName() !== 'env' ||
      env.getExpression().getText() !== 'process') return;
  defaults.push({ name, fallback, node: resolved });
  return fallback;
}

// Whether a dotenv-style file at the project root assigns the variable.
export function envAssigned(root: string, name: string) {
  let files: string[] = [];
  try { files = readdirSync(root).filter(file => /^\.env(?:\..+)?$/.test(file) && !/\.(?:example|sample|template)$/.test(file)); } catch { /* none */ }
  return files.some(file => {
    try {
      return new RegExp(`^\\s*(?:export\\s+)?${name.replace(/[^\w]/g, '')}\\s*=`, 'm').test(readFileSync(join(root, file), 'utf8'));
    } catch { return false; }
  });
}
