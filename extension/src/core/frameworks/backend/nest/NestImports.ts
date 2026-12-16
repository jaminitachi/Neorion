import { Node, SyntaxKind, type Identifier, type ReturnStatement, type Statement } from 'ts-morph';
import type { Assignment } from '../RunEnv';
import { bindArguments, callable, type Callable, computedImport, definition, dynamicImport, envValue, fromComputedImport, functionScope, literal,
  localFunction, value, withArguments, type FunctionNode } from './NestSyntax';

// An environment variable whose literal fallback decided a static value.
export type EnvDefault = { name: string; fallback?: string; assignment?: Assignment; node: Node };
export type UndeterminedSpread = { node: Node; name: string };
// `cond` marks an entry added under a guard that cannot be decided before the application runs.
type ImportEntry = { node: Node; spreads?: UndeterminedSpread[]; cond?: boolean };
type ListNote = EnvDefault | { node: Node };

const failed = Symbol('unresolved');

// Statically evaluates a module `imports:` list: array literals with spreads of const arrays and
// of local functions or static methods of project classes (awaited when async, their parameters
// bound to the call's arguments) that build an array from const/let arrays, `push` calls, an `if`
// or a `switch` on a literal, a bound argument or `process.env.X || 'default'` (evaluated for the
// default and reported through `defaults`, so callers mark the answer partial). Entries an `if` that
// cannot be decided adds are kept as `cond`; a `try` block runs as if nothing throws, unless its `catch` block adds
// modules too (then both are `cond`). An
// `await import()` of a computed path is reported through `unknown`, and the modules it binds are
// left out. Anything else is reported through `unknown` and may contribute entries from multiple branches.
export function staticModules(node: Node | undefined, unknown: (node: Node) => void, defaults: EnvDefault[]): ImportEntry[] {
  if (!node) return [];
  const notes: ListNote[] = [];
  const result = list(node, new Map(), notes, 0);
  if (result === failed) {
    unknown(node);
    return [];
  }
  for (const note of notes) {
    if ('name' in note) defaults.push(note);
    else unknown(note.node);
  }
  return result;
}

// The `imports` of a module literal a method returns (`return { module: AppModule, imports: [...modules, ...imports] }`),
// with the lists it names built by running the statements before that return (see step). Falls back to
// staticModules unless the return is a statement of the method body itself and every statement before it runs.
export function returnedModules(statement: ReturnStatement, field: Node | undefined, unknown: (node: Node) => void,
  defaults: EnvDefault[]): ImportEntry[] | undefined {
  if (!field) return [];
  const body = statement.getParent();
  if (!Node.isBlock(body)) return;
  const notes: ListNote[] = [];
  const env: Env = new Map();
  const before = body.getStatements().slice(0, body.getStatements().indexOf(statement));
  if (execute(before, env, notes, 0).kind !== 'next') return;
  // Each spread that cannot be followed (`...modules` of a loader that returns an unknown call) is reported alone.
  const result: ImportEntry[] = [];
  for (const element of Node.isArrayLiteralExpression(field) ? field.getElements() : [field]) {
    const entries = Node.isArrayLiteralExpression(field) && !Node.isSpreadElement(element) ? [{ node: element }] : list(element, env, notes, 0);
    if (entries === failed) notes.push({ node: element });
    else result.push(...entries);
  }
  for (const note of notes) {
    if ('name' in note) defaults.push(note);
    else unknown(note.node);
  }
  return result;
}

// `if (cached) return cached;`: a module an earlier call built and cached, returned again as it was. `cached` is a
// variable of the function itself (`const cached = this.getCached(key)`); a parameter returned as it came
// (`if (override) return override;`) is a value the caller chose, not a cache.
export function cacheHit(statement: Node) {
  return !!cacheVariable(statement);
}

// The variable `if (cached) return cached;` returns, declared in the same function as a lookup by key
// (`const cached = this.getCached(key)`, `cache.get(key)`) whose key the function also stores under
// (`return this.cacheModule(key, { ... })`, `cache.set(key, module)`). Any other local returned early
// (`const sso = options.sso ? this.build() : undefined; if (sso) return sso;`) is a module of its own.
export function cacheVariable(statement: Node) {
  const returned = Node.isReturnStatement(statement) ? statement.getExpression() : undefined;
  let branch: Node | undefined = statement.getParent();
  if (Node.isBlock(branch) && branch.getStatements().length === 1) branch = branch.getParent();
  if (!Node.isIfStatement(branch) || branch.getElseStatement() || !Node.isIdentifier(returned)) return;
  const test = branch.getExpression();
  const decl = Node.isIdentifier(test) ? definition(test) : undefined;
  const scope = statement.getFirstAncestor(node => functionScope(node));
  if (!Node.isVariableDeclaration(decl) || decl !== definition(returned) || !decl.getInitializer() ||
      decl.getFirstAncestor(node => functionScope(node)) !== scope || !scope) return;
  let lookup: Node | undefined = decl.getInitializer();
  while (Node.isAwaitExpression(lookup) || Node.isParenthesizedExpression(lookup) || Node.isAsExpression(lookup) ||
         Node.isNonNullExpression(lookup)) lookup = lookup.getExpression();
  const key = Node.isCallExpression(lookup) ? lookup.getArguments()[0] : undefined;
  if (!key || !(Node.isIdentifier(key) || literal(key) !== undefined)) return;
  const sameKey = (node: Node | undefined) => !!node && node.getText() === key.getText() &&
    (!Node.isIdentifier(key) || Node.isIdentifier(node) && definition(node) === definition(key));
  const stores = scope.getDescendantsOfKind(SyntaxKind.CallExpression).some(call => {
    if (call === lookup || call.getFirstAncestor(node => functionScope(node)) !== scope || !sameKey(call.getArguments()[0])) return false;
    const callee = call.getExpression();
    const parent = Node.isAwaitExpression(call.getParent()) ? call.getParent()!.getParent() : call.getParent();
    return Node.isPropertyAccessExpression(callee) && callee.getName() === 'set' || Node.isReturnStatement(parent);
  });
  return stores ? decl : undefined;
}

type Env = Map<Node, ImportEntry[]>;

function list(node: Node, env: Env, defaults: ListNote[], depth: number, branch = false): ImportEntry[] | typeof failed {
  if (depth > 8) return failed;
  const spread = Node.isSpreadElement(node) ? node.getExpression() : node;
  if (Node.isIdentifier(spread) && !unshared(spread, env)) return failed;
  const decl = Node.isIdentifier(spread) ? definition(spread) : undefined;
  if (decl && env.has(decl)) return [...env.get(decl)!];
  const resolved = value(spread);
  if (Node.isArrayLiteralExpression(resolved)) {
    const out: ImportEntry[] = [];
    for (const element of resolved.getElements()) {
      if (Node.isSpreadElement(element)) {
        const inner = list(element, env, defaults, depth + 1, branch);
        if (inner !== failed) out.push(...inner);
        else if (branch) defaults.push({ node: element });
        else return failed;
      } else out.push({ node: element });
    }
    return out;
  }
  if (Node.isConditionalExpression(resolved)) {
    const assumptions: EnvDefault[] = [];
    let undetermined: UndeterminedSpread | undefined;
    const test = envValue(resolved.getCondition(), (name, site, assignment) => assumptions.push({ name, node: site, assignment }),
      name => { undetermined = { node, name }; });
    if (test) {
      defaults.push(...assumptions);
      return list(test.value ? resolved.getWhenTrue() : resolved.getWhenFalse(), env, defaults, depth + 1, branch);
    }
    defaults.push({ node });
    const spreadSite = undetermined;
    return [resolved.getWhenTrue(), resolved.getWhenFalse()].flatMap(branch => {
      const notes: ListNote[] = [];
      const entries = list(branch, env, notes, depth + 1, true);
      if (entries === failed) return [];
      defaults.push(...notes);
      return spreadSite ? entries.map(entry => ({ ...entry, spreads: [...entry.spreads ?? [], spreadSite] })) : entries;
    });
  }
  if (Node.isCallExpression(resolved)) {
    const fn = callable(resolved.getExpression());
    // An async function's array is only the spread value once awaited.
    const args = fn && (!fn.isAsync() || awaited(spread)) ? bindArguments(fn as FunctionNode, resolved.getArguments()) : undefined;
    if (!fn || !args) return failed;
    return withArguments(args, () => run(fn, defaults, depth + 1));
  }
  return failed;
}

// An expression that is an awaited call, directly or through a const holding one.
function awaited(node: Node | undefined): boolean {
  while (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) || Node.isSatisfiesExpression(node) ||
         Node.isNonNullExpression(node)) node = node.getExpression();
  if (Node.isAwaitExpression(node)) return true;
  const decl = Node.isIdentifier(node) ? definition(node) : undefined;
  return Node.isVariableDeclaration(decl) && decl.getVariableStatement()?.getDeclarationKind() === 'const' && awaited(decl.getInitializer());
}

const mutators = new Set(['push', 'unshift']);

// An initializer that reads no list being built (`const isTest = process.env.NODE_ENV === 'test'`, a local arrow function).
function inert(node: Node, env: Env) {
  return ![node, ...node.getDescendantsOfKind(SyntaxKind.Identifier)].some(identifier => {
    const decl = Node.isIdentifier(identifier) ? definition(identifier) : undefined;
    return decl && env.has(decl);
  });
}

// True when every variable a list name resolves through (`const extra = modules`) is only read:
// spread into an array literal, used as an `imports:` value, returned, imported/exported under the
// same name, or pushed to in the function being evaluated (env). Any other use (`modules.push`
// elsewhere, `modules[0] = X`, an alias, a call argument) may change the list out of sight.
function unshared(node: Identifier, env: Env): boolean {
  const seen = new Set<Node>();
  for (let current: Node | undefined = node; Node.isIdentifier(current);) {
    const decl = definition(current);
    if (!Node.isVariableDeclaration(decl) || seen.has(decl)) return true;
    seen.add(decl);
    const name = decl.getNameNode();
    if (!Node.isIdentifier(name)) return false;
    const scope = decl.getFirstAncestor(parent => functionScope(parent));
    for (const reference of name.findReferencesAsNodes()) {
      if (reference === name) continue;
      const parent = reference.getParent();
      if (Node.isImportSpecifier(parent) || Node.isExportSpecifier(parent)) {
        if (parent.getAliasNode()) return false;
        continue;
      }
      if (Node.isSpreadElement(parent) && Node.isArrayLiteralExpression(parent.getParent())) continue;
      if (Node.isReturnStatement(parent)) continue;
      if ((Node.isPropertyAssignment(parent) && parent.getInitializer() === reference || Node.isShorthandPropertyAssignment(parent)) &&
          parent.getName() === 'imports') continue;
      const call = parent?.getParent();
      if (env.has(decl) && Node.isPropertyAccessExpression(parent) && mutators.has(parent.getName()) && parent.getExpression() === reference &&
          Node.isCallExpression(call) && call.getExpression() === parent && Node.isExpressionStatement(call.getParent()) &&
          call.getFirstAncestor(entry => functionScope(entry)) === scope) continue;
      return false;
    }
    let init: Node | undefined = decl.getInitializer();
    while (Node.isParenthesizedExpression(init) || Node.isAsExpression(init) || Node.isSatisfiesExpression(init) ||
           Node.isNonNullExpression(init)) init = init.getExpression();
    current = init;
  }
  return true;
}

function run(fn: Callable, defaults: ListNote[], depth: number): ImportEntry[] | typeof failed {
  // A generator's spread yields its `yield`ed values, not the array it returns. Parameters not bound to an
  // argument evaluate to nothing known.
  if (!Node.isArrowFunction(fn) && fn.isGenerator()) return failed;
  const body = fn.getBody();
  if (!body) return failed;
  if (!Node.isBlock(body)) return list(body, new Map(), defaults, depth);
  const env: Env = new Map();
  const found: ListNote[] = [];
  const outcome = execute(body.getStatements(), env, found, depth);
  if (outcome.kind !== 'return') return failed;
  defaults.push(...found);
  return outcome.value;
}

type Outcome = { kind: 'next' } | { kind: 'break' } | { kind: 'return'; value: ImportEntry[] } | { kind: 'fail' };

function execute(statements: Statement[], env: Env, defaults: ListNote[], depth: number, cond = false): Outcome {
  for (const statement of statements) {
    const outcome = step(statement, env, defaults, depth, cond);
    if (outcome.kind !== 'next') return outcome;
  }
  return { kind: 'next' };
}

function step(statement: Statement, env: Env, defaults: ListNote[], depth: number, cond = false): Outcome {
  const mark = (entries: ImportEntry[]) => cond ? entries.map(entry => ({ ...entry, cond: true })) : entries;
  if (Node.isVariableStatement(statement)) {
    for (const decl of statement.getDeclarations()) {
      const init = decl.getInitializer();
      const resolved = value(init);
      if (dynamicImport(resolved) && statement.getDeclarationKind() === 'const') {
        if (computedImport(resolved)) defaults.push({ node: resolved! });
        continue;
      }
      const constant = statement.getDeclarationKind() === 'const' && !!init && inert(init, env);
      if (!Node.isIdentifier(decl.getNameNode()) && !constant) return { kind: 'fail' };
      if (!init || !Node.isIdentifier(decl.getNameNode())) continue;
      if (Node.isArrayLiteralExpression(resolved) || Node.isCallExpression(resolved) && callable(resolved.getExpression())) {
        const notes: ListNote[] = [];
        const entries = list(init, env, notes, depth + 1);
        // A call that does not build a list (`const cached = this.getCached(key)`) is a const like any other.
        if (entries === failed && constant && Node.isCallExpression(resolved)) continue;
        if (entries === failed) return { kind: 'fail' };
        defaults.push(...notes);
        env.set(decl, mark(entries));
      // Any other initializer may mutate a list (`const last = modules.pop()`); a const reading none is inert.
      } else if (statement.getDeclarationKind() !== 'const' || staticString(init, []) === undefined && !inert(init, env)) return { kind: 'fail' };
    }
    return { kind: 'next' };
  }
  if (Node.isExpressionStatement(statement)) {
    const call = statement.getExpression();
    const access = Node.isCallExpression(call) ? call.getExpression() : undefined;
    const target = Node.isPropertyAccessExpression(access) ? access.getExpression() : undefined;
    const decl = Node.isIdentifier(target) ? definition(target) : undefined;
    if (!Node.isCallExpression(call) || !Node.isPropertyAccessExpression(access) || !mutators.has(access.getName()) ||
        !decl || !env.has(decl)) return { kind: 'fail' };
    const added: ImportEntry[] = [];
    for (const arg of call.getArguments()) {
      // A module bound from a computed `import()` path was reported where it is imported.
      const entries = Node.isSpreadElement(arg) ? list(arg, env, defaults, depth + 1) : fromComputedImport(arg) ? [] : [{ node: arg }];
      if (entries === failed) return { kind: 'fail' };
      added.push(...mark(entries));
    }
    if (access.getName() === 'push') env.get(decl)!.push(...added);
    else env.get(decl)!.unshift(...added);
    return { kind: 'next' };
  }
  if (Node.isBlock(statement)) return execute(statement.getStatements(), env, defaults, depth, cond);
  if (Node.isIfStatement(statement)) {
    const then = statement.getThenStatement();
    if (cacheHit(Node.isBlock(then) ? then.getStatements()[0] : then)) return { kind: 'next' };
    const test = envValue(statement.getExpression(), (name, node, assignment) => defaults.push({ name, node, assignment }));
    if (!test) {
      // Either branch may run: both add their entries as conditional, and neither may leave the function.
      for (const branch of [statement.getThenStatement(), statement.getElseStatement()]) {
        const outcome = branch ? step(branch, env, defaults, depth, true) : { kind: 'next' };
        if (outcome.kind !== 'next') return { kind: 'fail' };
      }
      return { kind: 'next' };
    }
    const branch = test.value ? statement.getThenStatement() : statement.getElseStatement();
    return branch ? step(branch, env, defaults, depth, cond) : { kind: 'next' };
  }
  if (Node.isTryStatement(statement)) {
    // A catch block that adds modules or returns is the fallback when the try block throws: the entries of
    // either block may be the ones that run, so both are conditional. A catch block that only logs adds none.
    const fallback = statement.getCatchClause()?.getBlock();
    if (fallback && (!inert(fallback, env) || fallback.getDescendantsOfKind(SyntaxKind.ReturnStatement)
      .some(exit => exit.getFirstAncestor(node => functionScope(node)) === statement.getFirstAncestor(node => functionScope(node))))) {
      for (const block of [statement.getTryBlock(), fallback]) {
        if (execute(block.getStatements(), env, defaults, depth, true).kind !== 'next') return { kind: 'fail' };
      }
      const final = statement.getFinallyBlock();
      return final ? execute(final.getStatements(), env, defaults, depth, cond) : { kind: 'next' };
    }
    const outcome = execute(statement.getTryBlock().getStatements(), env, defaults, depth, cond);
    const final = statement.getFinallyBlock();
    if (outcome.kind !== 'next' || !final) return outcome;
    return execute(final.getStatements(), env, defaults, depth, cond);
  }
  if (Node.isBreakStatement(statement)) return statement.getLabel() || cond ? { kind: 'fail' } : { kind: 'break' };
  if (Node.isReturnStatement(statement)) {
    if (cond) return { kind: 'fail' };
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
      const label = literal(clause.getExpression());
      if (label === undefined) return { kind: 'fail' };
      if (label === subject && start === -1) start = index;
    }
    if (start === -1) start = clauses.findIndex(clause => Node.isDefaultClause(clause));
    if (start === -1) return { kind: 'next' };
    // Cases fall through until a break or return.
    for (const clause of clauses.slice(start)) {
      const outcome = execute(clause.getStatements(), env, defaults, depth, cond);
      if (outcome.kind === 'break') return { kind: 'next' };
      if (outcome.kind !== 'next') return outcome;
    }
    return { kind: 'next' };
  }
  if (statement.getKind() === SyntaxKind.EmptyStatement) return { kind: 'next' };
  return { kind: 'fail' };
}

// A string known before the application runs: a literal, a const holding one, or
// `process.env.X || 'literal'` / `?? 'literal'` evaluated under the run environment assumption.
function staticString(node: Node | undefined, defaults: ListNote[]): string | undefined {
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
  const assumed = envValue(left, (key, _site, assignment) => defaults.push({ name: key, fallback, assignment, node: resolved }));
  if (!assumed) return;
  return typeof assumed.value === 'string' && (assumed.value || resolved.getOperatorToken().getKind() === SyntaxKind.QuestionQuestionToken)
    ? assumed.value : fallback;
}
