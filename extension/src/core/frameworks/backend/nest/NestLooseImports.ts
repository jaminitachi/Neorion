import { Node, SyntaxKind, type Statement, type VariableDeclaration } from 'ts-morph';
import { bindable, callable, definition, envValue, functionScope, listRead, opaqueObject, prop, unmutated, value, type Arguments, type EnvAssumption } from './NestSyntax';

// A module a dynamic module's `imports` list reaches through code the strict evaluator (NestImports) does not
// model: arrays built with push/unshift under conditions, try blocks, and awaited loader helpers that return an
// array. `cond` marks an entry only an undecided condition adds; `helper` an entry a loader helper returns.
// Callers must keep the answer partial: this is an approximation of what Nest imports, never a proof.
export type LooseEntry = { node: Node; cond: boolean; helper: boolean };
export type LooseContext = {
  // An element or call that cannot be followed; it is skipped.
  skip: (node: Node) => void;
  // A condition that cannot be decided at the default run; the entries it guards are kept as `cond`.
  undecided: (node: Node) => void;
  assumed: EnvAssumption;
};

type Scope = { lists: Map<Node, LooseEntry[]>; opaque: Set<Node>; params: Map<Node, Node>; cond: boolean; helper: boolean };
type Outcome = { kind: 'next' } | { kind: 'return'; value: LooseEntry[] | undefined };

const depthLimit = 6;

const strip = (node: Node | undefined) => {
  while (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) || Node.isSatisfiesExpression(node) ||
         Node.isNonNullExpression(node)) node = node.getExpression();
  return node;
};

// The entries a spread of a dynamic module's `imports:` literal reaches. The function holding the literal runs up to
// its return statement to build the local lists. Undefined when the spread cannot be followed at all.
export function looseModules(spread: Node, args: Arguments | undefined, context: LooseContext): LooseEntry[] | undefined {
  const fn = spread.getFirstAncestor(parent => functionScope(parent));
  const body = fn && (fn as { getBody?: () => Node | undefined }).getBody?.();
  if (!Node.isBlock(body)) return;
  const statement = body.getStatements().find(entry => entry.getStart() <= spread.getStart() && spread.getEnd() <= entry.getEnd());
  if (!Node.isReturnStatement(statement)) return;
  const params = new Map<Node, Node>();
  // Only a parameter nothing changes stands for its argument (`options.flag ??= true` leaves it unbound).
  for (const [parameter, nodes] of args ?? []) if (nodes?.length === 1 && bindable(parameter, nodes[0])) params.set(parameter, nodes[0]);
  // Reports only count when the spread is followed.
  const reports: (() => void)[] = [];
  const walker = new Walker({ skip: node => reports.push(() => context.skip(node)),
    undecided: node => reports.push(() => context.undecided(node)), assumed: (...args) => reports.push(() => context.assumed(...args)) });
  const scope: Scope = { lists: new Map(), opaque: new Set(), params, cond: false, helper: false };
  const before = body.getStatements().slice(0, body.getStatements().indexOf(statement));
  if (walker.execute(before, scope, 0).kind !== 'next') return;
  const result = walker.evaluate(Node.isSpreadElement(spread) ? spread.getExpression() : spread, scope, 0);
  if (result) reports.forEach(report => report());
  return result;
}

class Walker {
  // Helpers being evaluated, so a recursive helper is not followed again.
  private active = new Set<Node>();

  constructor(private context: LooseContext) {}

  evaluate(node: Node, scope: Scope, depth: number): LooseEntry[] | undefined {
    if (depth > depthLimit) return;
    let current = strip(node);
    let awaited = false;
    for (let hops = 0; hops < 8; hops++) {
      if (Node.isAwaitExpression(current)) {
        awaited = true;
        current = strip(current.getExpression());
        continue;
      }
      if (!Node.isIdentifier(current)) break;
      const decl = definition(current);
      // A list spread under an undecided condition only adds its entries when that condition holds.
      if (decl && scope.lists.has(decl)) {
        return scope.lists.get(decl)!.map(entry => ({ ...entry, cond: entry.cond || scope.cond, helper: entry.helper || scope.helper }));
      }
      // A module-level const list is only followed when nothing changes it.
      if (!Node.isVariableDeclaration(decl) || decl.getVariableStatement()?.getDeclarationKind() !== 'const' ||
          !unmutated(current, listRead)) return;
      current = strip(decl.getInitializer());
    }
    if (Node.isArrayLiteralExpression(current)) {
      const out: LooseEntry[] = [];
      for (const element of current.getElements()) {
        if (Node.isSpreadElement(element)) {
          const inner = this.evaluate(element.getExpression(), scope, depth + 1);
          if (inner) out.push(...inner);
          else this.context.skip(element);
        } else if (!this.opaqueEntry(element, scope)) out.push({ node: element, cond: scope.cond, helper: scope.helper });
      }
      return out;
    }
    if (Node.isConditionalExpression(current)) {
      const test = this.decide(current.getCondition(), scope);
      if (test) return this.evaluate(test.value ? current.getWhenTrue() : current.getWhenFalse(), scope, depth + 1);
      this.context.undecided(current.getCondition());
      const branch = { ...scope, cond: true };
      return [current.getWhenTrue(), current.getWhenFalse()].flatMap(entry => this.evaluate(entry, branch, depth + 1) ?? []);
    }
    if (Node.isCallExpression(current)) return this.call(current, awaited, scope, depth);
  }

  // A project function or static method that returns an array (`await Loader.loadModules(configs)`).
  private call(call: import('ts-morph').CallExpression, awaited: boolean, scope: Scope, depth: number): LooseEntry[] | undefined {
    const fn = callable(call.getExpression());
    if (!fn || this.active.has(fn) || fn.isAsync() && !awaited) return;
    if (!Node.isArrowFunction(fn) && fn.isGenerator()) return;
    const params = new Map<Node, Node>();
    const args = call.getArguments();
    for (const [index, parameter] of fn.getParameters().entries()) {
      let argument: Node | undefined = args[index];
      // Past a spread argument, positions no longer line up with parameters.
      if (argument && Node.isSpreadElement(argument)) break;
      if (!argument || parameter.isRestParameter()) continue;
      // An argument naming the caller's own parameter stands for what that parameter is bound to.
      const outer = Node.isIdentifier(strip(argument)) ? definition(strip(argument)) : undefined;
      if (outer && scope.params.has(outer)) argument = scope.params.get(outer);
      else if (outer && Node.isParameterDeclaration(outer)) continue;
      if (bindable(parameter, argument)) params.set(parameter, argument!);
    }
    const body = fn.getBody();
    const inner: Scope = { lists: new Map(), opaque: new Set(), params, cond: scope.cond, helper: true };
    // What the helper's body reports only counts when its result is used.
    const outer = this.context;
    const reports: (() => void)[] = [];
    this.context = { skip: node => reports.push(() => outer.skip(node)), undecided: node => reports.push(() => outer.undecided(node)),
      assumed: (...args) => reports.push(() => outer.assumed(...args)) };
    this.active.add(fn);
    let result: LooseEntry[] | undefined;
    try {
      if (!Node.isBlock(body)) result = body ? this.evaluate(body, inner, depth + 1) : undefined;
      else {
        const outcome = this.execute(body.getStatements(), inner, depth + 1);
        result = outcome.kind === 'return' ? outcome.value : undefined;
      }
    } finally {
      this.active.delete(fn);
      this.context = outer;
    }
    if (result) reports.forEach(report => report());
    return result;
  }

  execute(statements: Statement[], scope: Scope, depth: number): Outcome {
    for (const statement of statements) {
      const outcome = this.step(statement, scope, depth);
      if (outcome.kind !== 'next') return outcome;
    }
    return { kind: 'next' };
  }

  private step(statement: Statement, scope: Scope, depth: number): Outcome {
    if (Node.isVariableStatement(statement)) {
      for (const decl of statement.getDeclarations()) this.declare(decl, scope, depth);
      return { kind: 'next' };
    }
    if (Node.isExpressionStatement(statement)) {
      const call = strip(statement.getExpression());
      const access = Node.isCallExpression(call) ? call.getExpression() : undefined;
      const target = Node.isPropertyAccessExpression(access) ? strip(access.getExpression()) : undefined;
      const decl = Node.isIdentifier(target) ? definition(target) : undefined;
      if (Node.isCallExpression(call) && Node.isPropertyAccessExpression(access) && decl && scope.lists.has(decl) &&
          ['push', 'unshift'].includes(access.getName())) {
        const added: LooseEntry[] = [];
        for (const argument of call.getArguments()) {
          if (Node.isSpreadElement(argument)) {
            const inner = this.evaluate(argument.getExpression(), scope, depth + 1);
            if (inner) added.push(...inner);
            else this.context.skip(argument);
          } else if (!this.opaqueEntry(argument, scope)) added.push({ node: argument, cond: scope.cond, helper: scope.helper });
        }
        const list = scope.lists.get(decl)!;
        if (access.getName() === 'push') list.push(...added);
        else list.unshift(...added);
      } else this.untracked(statement, scope);
      return { kind: 'next' };
    }
    if (Node.isBlock(statement)) return this.execute(statement.getStatements(), scope, depth);
    if (Node.isIfStatement(statement)) {
      const test = this.decide(statement.getExpression(), scope);
      if (test) {
        const branch = test.value ? statement.getThenStatement() : statement.getElseStatement();
        return branch ? this.step(branch, scope, depth) : { kind: 'next' };
      }
      this.context.undecided(statement.getExpression());
      const branch = { ...scope, cond: true };
      for (const entry of [statement.getThenStatement(), statement.getElseStatement()]) {
        // A return on an undecided branch leaves the list unknown.
        if (entry && this.step(entry, branch, depth).kind !== 'next') return { kind: 'return', value: undefined };
      }
      return { kind: 'next' };
    }
    if (Node.isTryStatement(statement)) {
      // A try block may stop at any statement: what it adds may not be imported.
      this.context.undecided(statement.getTryBlock());
      const branch = { ...scope, cond: true };
      const blocks = [statement.getTryBlock(), statement.getCatchClause()?.getBlock()];
      for (const block of blocks) {
        if (block && this.execute(block.getStatements(), branch, depth).kind !== 'next') return { kind: 'return', value: undefined };
      }
      const finallyBlock = statement.getFinallyBlock();
      return finallyBlock ? this.execute(finallyBlock.getStatements(), scope, depth) : { kind: 'next' };
    }
    if (Node.isReturnStatement(statement)) {
      const expression = statement.getExpression();
      return { kind: 'return', value: expression ? this.evaluate(expression, scope, depth + 1) : undefined };
    }
    this.untracked(statement, scope);
    return { kind: 'next' };
  }

  private declare(decl: VariableDeclaration, scope: Scope, depth: number) {
    const init = strip(decl.getInitializer());
    const name = decl.getNameNode();
    let target = init;
    while (Node.isAwaitExpression(target)) target = strip(target.getExpression());
    // `const { XModule } = await import(specifier)`: a specifier other than a literal names an unknown file.
    if (Node.isCallExpression(target) && target.getExpression().getKind() === SyntaxKind.ImportKeyword) {
      const specifier = target.getArguments()[0];
      if (!Node.isStringLiteral(specifier) && !Node.isNoSubstitutionTemplateLiteral(specifier)) {
        this.context.skip(target);
        for (const element of name.getDescendantsOfKind(SyntaxKind.BindingElement)) scope.opaque.add(element);
        if (Node.isIdentifier(name)) scope.opaque.add(decl);
      }
      return;
    }
    if (!Node.isIdentifier(name) || !init) return;
    const listLike = Node.isArrayLiteralExpression(target) || Node.isConditionalExpression(target) ||
      Node.isCallExpression(target) && !!callable(target.getExpression());
    if (!listLike) return;
    const entries = this.evaluate(init, scope, depth + 1);
    if (!entries) this.context.skip(init);
    scope.lists.set(decl, entries ?? []);
  }

  // A statement the walker does not model that still names a list it tracks may change that list.
  private untracked(statement: Statement, scope: Scope) {
    if (statement.getDescendantsOfKind(SyntaxKind.Identifier).some(identifier => {
      const decl = definition(identifier);
      return !!decl && scope.lists.has(decl);
    })) this.context.skip(statement);
  }

  // An entry whose module comes from a dynamic import already reported as unresolved.
  private opaqueEntry(node: Node, scope: Scope) {
    let root = strip(node);
    while (Node.isAwaitExpression(root) || Node.isCallExpression(root) || Node.isPropertyAccessExpression(root)) root = strip(root.getExpression());
    const decl = Node.isIdentifier(root) ? definition(root) : undefined;
    return !!decl && scope.opaque.has(decl);
  }

  // A condition at the default run: a parameter's field (`configs.FLAG` for `register({ FLAG: false })`), a
  // const, `!`, `&&`, `||`, and the process.env reads envValue decides. Undefined when undecided.
  decide(node: Node, scope: Scope): { value: unknown } | undefined {
    const expression = strip(node);
    if (Node.isPrefixUnaryExpression(expression) && expression.getOperatorToken() === SyntaxKind.ExclamationToken) {
      const operand = this.decide(expression.getOperand(), scope);
      return operand && { value: !operand.value };
    }
    if (Node.isBinaryExpression(expression)) {
      const operator = expression.getOperatorToken().getKind();
      if (operator === SyntaxKind.AmpersandAmpersandToken || operator === SyntaxKind.BarBarToken) {
        const and = operator === SyntaxKind.AmpersandAmpersandToken;
        const left = this.decide(expression.getLeft(), scope);
        if (left && (and ? !left.value : !!left.value)) return left;
        const right = this.decide(expression.getRight(), scope);
        if (left) return right;
        // Undecided on the left: only a right side that settles the result decides it.
        return right && (and ? !right.value : !!right.value) ? right : undefined;
      }
    }
    if (Node.isPropertyAccessExpression(expression)) {
      const object = strip(expression.getExpression());
      const decl = Node.isIdentifier(object) ? definition(object) : undefined;
      if (decl && scope.params.has(decl)) {
        const bound = value(scope.params.get(decl));
        // A field a spread (`{ ...defaults, flag: false }`) may supply is undecided, not absent.
        if (!Node.isObjectLiteralExpression(bound) || opaqueObject(bound)) return;
        const field = prop(bound, expression.getName());
        return field ? envValue(field, this.context.assumed) : { value: undefined };
      }
    }
    if (Node.isIdentifier(expression)) {
      const decl = definition(expression);
      if (Node.isVariableDeclaration(decl) && decl.getVariableStatement()?.getDeclarationKind() === 'const' && decl.getInitializer() &&
          decl.getFirstAncestor(parent => functionScope(parent)) === expression.getFirstAncestor(parent => functionScope(parent))) {
        return this.decide(decl.getInitializer()!, scope);
      }
    }
    return envValue(expression, this.context.assumed);
  }
}
