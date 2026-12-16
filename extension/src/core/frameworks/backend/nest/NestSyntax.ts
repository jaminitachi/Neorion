import { Node, SyntaxKind, ts, type Expression, type MethodDeclaration, type Project } from 'ts-morph';
import { RunEnv, type Assignment } from '../RunEnv';

export function value(node: Node | undefined, seen = new Set<Node>()): Node | undefined {
  if (!node || seen.has(node)) return;
  seen.add(node);
  if (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) ||
      Node.isSatisfiesExpression(node) || Node.isNonNullExpression(node) || Node.isAwaitExpression(node)) {
    return value(node.getExpression(), seen);
  }
  if (Node.isIdentifier(node)) {
    const declaration = definition(node);
    const argument = declaration && boundArguments.get(declaration);
    if (argument) return value(argument, seen);
    if (Node.isVariableDeclaration(declaration) &&
        declaration.getVariableStatement()?.getDeclarationKind() === 'const') {
      return value(declaration.getInitializer(), seen);
    }
  }
  return node;
}

// Parameters of the function being evaluated, bound to the call's argument expressions (see withArguments).
const boundArguments = new Map<Node, Node>();
export const argumentsBound = () => boundArguments.size > 0;

// Answers that hold for one analysis: readRunEnv starts a new one.
const analysisCaches: { map: WeakMap<Node, any> }[] = [];
export function analysisCache<V>(): { map: WeakMap<Node, V> } {
  const cache = { map: new WeakMap<Node, V>() };
  analysisCaches.push(cache);
  return cache;
}

// Evaluates `run` with each parameter in `args` standing for its call-site argument: `value` follows a bound parameter
// to its argument, and envValue reads properties of an object literal argument (`configs.FLAG`). A rest parameter, one
// without a single argument, and one whose value may change before it is read stay unbound: the function writes to it
// or to a field of it (`options.flag ??= true`), calls a method on it (`modules.push(X)`), or passes it, or a const the
// argument names, where it may be changed (`Object.assign(options, defaults)`).
export function withArguments<T>(args: Arguments | undefined, run: () => T): T {
  const added: Node[] = [];
  for (const [parameter, nodes] of args ?? []) {
    if (nodes?.length !== 1 || boundArguments.has(parameter) || !Node.isParameterDeclaration(parameter) ||
        parameter.isRestParameter()) continue;
    const name = parameter.getNameNode();
    if (!Node.isIdentifier(name) || !readOnly(name) || !readOnlyArgument(nodes[0])) continue;
    boundArguments.set(parameter, nodes[0]);
    added.push(parameter);
  }
  try {
    return run();
  } finally {
    for (const parameter of added) boundArguments.delete(parameter);
  }
}

// A const the argument names (`const opts = { ... }; X.register(opts)`), through to its initializer, is only read.
function readOnlyArgument(node: Node | undefined): boolean {
  const seen = new Set<Node>();
  for (;;) {
    while (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) || Node.isSatisfiesExpression(node) ||
           Node.isNonNullExpression(node)) node = node.getExpression();
    const decl = Node.isIdentifier(node) ? definition(node) : undefined;
    if (!Node.isVariableDeclaration(decl) || seen.has(decl)) return true;
    seen.add(decl);
    const name = decl.getNameNode();
    if (!Node.isIdentifier(name) || !readOnly(name)) return false;
    node = decl.getVariableStatement()?.getDeclarationKind() === 'const' ? decl.getInitializer() : undefined;
  }
}

// True when no reference to `name` can change what it holds or an object it reaches: none assigns it or a member of it
// (`options.flag ??= true`, `delete options.x`), calls a method on it (`modules.push(X)`), or passes it anywhere but
// to a parameter of a project function that is itself read-only (`Loader.loadModules(configs)`); an alias must be too.
// Each name is followed once per check, up to 1000 names. Answers last for the analysis (readRunEnv starts a new one),
// so 70 `X.register(configs)` calls do not repeat the walk: a read-only name makes every name its check followed
// read-only too (a name already being checked was assumed read-only), and otherwise only the checked name is kept.
const readOnlyAnswers = analysisCache<boolean>();
function readOnly(name: Node, seen = new Set<Node>()): boolean {
  if (seen.has(name)) return true;
  const top = !seen.size;
  if (readOnlyAnswers.map.has(name)) return readOnlyAnswers.map.get(name)!;
  seen.add(name);
  if (!Node.isIdentifier(name) || seen.size > 1000) return false;
  const written = (node: Node) => {
    const parent = node.getParent();
    return Node.isBinaryExpression(parent) && parent.getLeft() === node &&
      parent.getOperatorToken().getKind() >= SyntaxKind.FirstAssignment && parent.getOperatorToken().getKind() <= SyntaxKind.LastAssignment ||
      (Node.isPrefixUnaryExpression(parent) || Node.isPostfixUnaryExpression(parent)) &&
      [SyntaxKind.PlusPlusToken, SyntaxKind.MinusMinusToken].includes(parent.getOperatorToken()) ||
      Node.isDeleteExpression(parent);
  };
  const unwrapped = (node: Node) => {
    let parent = node.getParent();
    while ((Node.isParenthesizedExpression(parent) || Node.isAsExpression(parent) || Node.isSatisfiesExpression(parent) ||
            Node.isNonNullExpression(parent)) && parent.getExpression() === node) {
      node = parent;
      parent = node.getParent();
    }
    return node;
  };
  const answer = name.findReferencesAsNodes().every(reference => {
    if (reference === name) return true;
    let node = unwrapped(reference);
    let parent = node.getParent();
    if (written(node)) return false;
    if ((Node.isPropertyAccessExpression(parent) || Node.isElementAccessExpression(parent)) && parent.getExpression() === node) {
      while ((Node.isPropertyAccessExpression(parent) || Node.isElementAccessExpression(parent)) && parent.getExpression() === node) {
        node = unwrapped(parent);
        parent = node.getParent();
      }
      return !written(node) && !(Node.isCallExpression(parent) && parent.getExpression() === node);
    }
    if (Node.isCallExpression(parent) && parent.getArguments().includes(node)) {
      const fn = callable(parent.getExpression());
      // A module from a computed `import()` path is reported where it is imported (see staticModules).
      if (!fn && fromComputedImport(parent.getExpression())) return true;
      const index = parent.getArguments().indexOf(node);
      const parameter = fn?.getParameters()[index];
      return !!parameter && !parameter.isRestParameter() &&
        !parent.getArguments().slice(0, index).some(arg => Node.isSpreadElement(arg)) && readOnly(parameter.getNameNode(), seen);
    }
    if (Node.isNewExpression(parent) && parent.getArguments().includes(node)) return false;
    if (Node.isVariableDeclaration(parent) && parent.getInitializer() === node) {
      return !Node.isIdentifier(parent.getNameNode()) || readOnly(parent.getNameNode(), seen);
    }
    return true;
  });
  if (top) for (const checked of answer ? seen : [name]) readOnlyAnswers.map.set(checked, answer);
  return answer;
}

// `import('./x')`: binding its result (`const { XModule } = await import('./x')`) runs only the module's top level.
export const dynamicImport = (node: Node | undefined) => Node.isCallExpression(node) && node.getExpression().getKind() === SyntaxKind.ImportKeyword;
// `import(`${dir}/x`)`: a path that is not a constant string cannot be followed.
export const computedImport = (node: Node | undefined) => dynamicImport(node) &&
  literal((node as import('ts-morph').CallExpression).getArguments()[0]) === undefined;

// A module expression (`await AuditModule.register(configs)`) whose class is bound from a computed `await import()`.
export function fromComputedImport(node: Node): boolean {
  let root: Node | undefined = node;
  while (Node.isAwaitExpression(root) || Node.isParenthesizedExpression(root) || Node.isCallExpression(root) ||
         Node.isPropertyAccessExpression(root)) root = root.getExpression();
  const decl = Node.isIdentifier(root) ? definition(root) : undefined;
  return Node.isBindingElement(decl) && computedImport(value(decl.getFirstAncestorByKind(SyntaxKind.VariableDeclaration)?.getInitializer()));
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

// The run configuration of the project analyzeNest reads (see RunEnv), fresh for each analysis.
const runEnvs = new WeakMap<Project, RunEnv>();
export function readRunEnv(project: Project, root: string) {
  runEnvs.set(project, new RunEnv(root));
  for (const cache of analysisCaches) cache.map = new WeakMap();
}

export type EnvAssumption = (name: string, node: Node, assignment?: Assignment) => void;

// Folds expressions over assumed environment values and reports each environment read.
export function envValue(node: Node | undefined, assumed: EnvAssumption, undetermined?: (name: string) => void): { value: unknown } | undefined {
  const resolved = value(node);
  const text = literal(resolved);
  if (text !== undefined) return { value: text };
  if (Node.isNumericLiteral(resolved)) return { value: resolved.getLiteralValue() };
  if (Node.isTrueLiteral(resolved) || Node.isFalseLiteral(resolved)) return { value: Node.isTrueLiteral(resolved) };
  if (Node.isNullLiteral(resolved)) return { value: null };
  if (Node.isIdentifier(resolved) && resolved.getText() === 'undefined' && !definition(resolved)) return { value: undefined };
  if (Node.isCallExpression(resolved)) {
    // `value.startsWith('http')` on a folded string (String.prototype startsWith/endsWith/includes).
    const method = Node.isPropertyAccessExpression(resolved.getExpression()) ? (resolved.getExpression() as import('ts-morph').PropertyAccessExpression) : undefined;
    if (method && ['startsWith', 'endsWith', 'includes'].includes(method.getName()) && resolved.getArguments().length === 1) {
      const argument = literal(resolved.getArguments()[0]);
      const receiver = argument === undefined ? undefined : envValue(method.getExpression(), assumed, undetermined);
      return typeof receiver?.value === 'string' ? { value: (receiver.value as any)[method.getName()](argument) } : undefined;
    }
    const read = configRead(resolved);
    if (!read) return;
    const assignment = runEnvs.get(resolved.getProject())?.get(read.name, resolved.getSourceFile().getFilePath());
    if (assignment === null) {
      undetermined?.(read.name);
      return;
    }
    const fallback = read.fallback ? envValue(read.fallback, assumed, undetermined) : { value: undefined };
    if (!fallback) return;
    assumed(read.name, resolved, assignment);
    return { value: assignment ? assignment.value : fallback.value };
  }
  // A property of an object literal a bound parameter stands for (`configs.FLAG` in `register({ FLAG: false })`).
  if (Node.isPropertyAccessExpression(resolved) && Node.isIdentifier(resolved.getExpression()) &&
      boundArguments.has(definition(resolved.getExpression())!)) {
    const object = value(resolved.getExpression());
    if (!Node.isObjectLiteralExpression(object) || opaqueObject(object)) return;
    const field = prop(object, resolved.getName());
    return field ? envValue(field, assumed, undetermined) : { value: undefined };
  }
  if (Node.isPropertyAccessExpression(resolved) || Node.isElementAccessExpression(resolved)) {
    const env = resolved.getExpression();
    const name = Node.isPropertyAccessExpression(resolved) ? resolved.getName() : literal(resolved.getArgumentExpression());
    if (!name || !Node.isPropertyAccessExpression(env) || env.getName() !== 'env' || env.getExpression().getText() !== 'process') return;
    const runEnv = runEnvs.get(resolved.getProject());
    const file = resolved.getSourceFile().getFilePath();
    const assignment = runEnv?.get(name, file);
    if (assignment === null) {
      undetermined?.(name);
      return;
    }
    assumed(name, resolved, assignment);
    return { value: assignment?.value };
  }
  if (Node.isPrefixUnaryExpression(resolved) && resolved.getOperatorToken() === SyntaxKind.ExclamationToken) {
    const operand = envValue(resolved.getOperand(), assumed, undetermined);
    return operand && { value: !operand.value };
  }
  if (Node.isConditionalExpression(resolved)) {
    const test = envValue(resolved.getCondition(), assumed, undetermined);
    return test && envValue(test.value ? resolved.getWhenTrue() : resolved.getWhenFalse(), assumed, undetermined);
  }
  if (!Node.isBinaryExpression(resolved)) return;
  const left = envValue(resolved.getLeft(), assumed, undetermined);
  if (!left) return;
  const operator = resolved.getOperatorToken().getKind();
  if (operator === SyntaxKind.AmpersandAmpersandToken) return left.value ? envValue(resolved.getRight(), assumed, undetermined) : left;
  if (operator === SyntaxKind.BarBarToken) return left.value ? left : envValue(resolved.getRight(), assumed, undetermined);
  if (operator === SyntaxKind.QuestionQuestionToken) return left.value != null ? left : envValue(resolved.getRight(), assumed, undetermined);
  const right = envValue(resolved.getRight(), assumed, undetermined);
  if (!right) return;
  if (operator === SyntaxKind.EqualsEqualsEqualsToken) return { value: left.value === right.value };
  if (operator === SyntaxKind.ExclamationEqualsEqualsToken) return { value: left.value !== right.value };
  if (operator === SyntaxKind.EqualsEqualsToken) return { value: left.value == right.value };
  if (operator === SyntaxKind.ExclamationEqualsToken) return { value: left.value != right.value };
}

// `config.get('X')` or `config.get('X', fallback)` on a @nestjs/config ConfigService: ConfigService.get returns the
// process environment value (ConfigModule loads .env files into it, which RunEnv reads too) or the fallback. Not decided
// when a ConfigModule.forRoot `load` factory or validation option of the project may name the key (it can supply or
// default the value), or the options cannot be read.
function configRead(call: import('ts-morph').CallExpression): { name: string; fallback?: Node } | undefined {
  const access = call.getExpression();
  if (!Node.isPropertyAccessExpression(access) || access.getName() !== 'get' || !configService(access.getExpression())) return;
  const [key, fallback, ...rest] = call.getArguments();
  const name = literal(key);
  if (!name || !/^[A-Za-z_]\w*$/.test(name) || rest.length || Node.isObjectLiteralExpression(value(fallback))) return;
  const sources = configSources(call.getProject());
  if (sources === undefined || sources.includes(name)) return;
  return { name, fallback };
}

function configService(node: Node): boolean {
  const decl = definition(node);
  if (!Node.isParameterDeclaration(decl) && !Node.isVariableDeclaration(decl)) return false;
  const type = decl.getTypeNode();
  if (Node.isTypeReference(type) && imported(type.getTypeName(), '@nestjs/config') === 'ConfigService') return true;
  // `const config = app.get(ConfigService)`.
  const init = Node.isVariableDeclaration(decl) && decl.getVariableStatement()?.getDeclarationKind() === 'const' ?
    value(decl.getInitializer()) : undefined;
  return Node.isCallExpression(init) && member(init.getExpression())?.getName() === 'get' &&
    imported(init.getArguments()[0], '@nestjs/config') === 'ConfigService';
}

// The text of every ConfigModule.forRoot `load`, `validate` and `validationSchema` option in the project, with the
// declarations they name; undefined when an options object cannot be read.
const configTexts = new WeakMap<Project, string | null>();
function configSources(project: Project) {
  if (!configTexts.has(project)) {
    let text: string | null = '';
    const named = (node: Node | undefined, depth = 0): string => {
      if (!node || depth > 3) return '';
      const resolved = value(node);
      const decl = Node.isIdentifier(resolved) ? definition(resolved) : undefined;
      if (decl && !decl.getSourceFile().isDeclarationFile()) return decl.getText();
      if (Node.isArrayLiteralExpression(resolved)) return resolved.getElements().map(element => named(element, depth + 1)).join('\n');
      return resolved?.getText() ?? '';
    };
    for (const file of project.getSourceFiles()) {
      if (file.isDeclarationFile() || !file.getImportDeclarations().some(entry => entry.getModuleSpecifierValue() === '@nestjs/config')) continue;
      for (const call of file.getDescendantsOfKind(SyntaxKind.CallExpression)) {
        const access = call.getExpression();
        if (!Node.isPropertyAccessExpression(access) || !/^forRoot(?:Async)?$/.test(access.getName()) ||
            imported(access.getExpression(), '@nestjs/config') !== 'ConfigModule') continue;
        const options = value(call.getArguments()[0]);
        if (options && (!Node.isObjectLiteralExpression(options) || opaqueObject(options) || access.getName() !== 'forRoot')) {
          text = null;
          break;
        }
        for (const key of ['load', 'validate', 'validationSchema']) text += '\n' + named(prop(options, key));
      }
      if (text === null) break;
    }
    configTexts.set(project, text);
  }
  return configTexts.get(project) ?? undefined;
}

const metadataKeys = new Set(['controllers', 'imports', 'providers', 'exports']);

// True when every const a value resolves through (`providers`, `const extra = base`, spreads of an
// array literal) is only read where `allowed` says. Any other use (`providers.push(...)`,
// `providers[0] = X`, an alias, a call argument, `Object.assign(mod, ...)`) may change it out of sight.
export function unmutated(node: Node | undefined, allowed: (reference: Node) => boolean, seen = new Set<Node>()): boolean {
  while (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) || Node.isSatisfiesExpression(node) ||
         Node.isNonNullExpression(node) || Node.isAwaitExpression(node)) node = node.getExpression();
  if (Node.isArrayLiteralExpression(node)) {
    return node.getElements().every(element => !Node.isSpreadElement(element) || unmutated(element.getExpression(), listRead, seen));
  }
  if (Node.isConditionalExpression(node)) {
    return unmutated(node.getWhenTrue(), allowed, seen) && unmutated(node.getWhenFalse(), allowed, seen);
  }
  const decl = Node.isShorthandPropertyAssignment(node) ? node.getValueSymbol()?.getDeclarations()[0]
    : Node.isIdentifier(node) ? definition(node) : undefined;
  if (!Node.isVariableDeclaration(decl) || seen.has(decl)) return true;
  seen.add(decl);
  const name = decl.getNameNode();
  if (!Node.isIdentifier(name)) return false;
  if (name.findReferencesAsNodes().some(reference => reference !== name && !allowed(reference))) return false;
  return unmutated(decl.getInitializer(), allowed, seen);
}

// A metadata list read as an array element spread or as a module metadata field value, directly or as a branch of
// a conditional in that position (`...(cond ? list : [])`).
export function listRead(reference: Node) {
  let node = reference;
  let parent = reference.getParent();
  while (Node.isParenthesizedExpression(parent) || Node.isConditionalExpression(parent) && parent.getCondition() !== node) {
    node = parent;
    parent = parent.getParent();
  }
  if (Node.isSpreadElement(parent)) return Node.isArrayLiteralExpression(parent.getParent());
  if (Node.isShorthandPropertyAssignment(parent)) return metadataKeys.has(parent.getName());
  return Node.isPropertyAssignment(parent) && parent.getInitializer() === node && metadataKeys.has(parent.getName());
}

// True unless a const list or metadata object literal holding `node` (`const metadata = { controllers: [...] }`) is used
// other than as a list read or as a decorator argument (`@Module(metadata)`), so it may change out of sight.
function unmutatedContainer(node: Node): boolean {
  for (let current = node.getParent(); current; current = current.getParent()) {
    if (Node.isVariableDeclaration(current)) {
      const name = current.getNameNode();
      return Node.isIdentifier(name) && name.findReferencesAsNodes().every(reference => reference === name || listRead(reference) ||
        Node.isCallExpression(reference.getParent()) && Node.isDecorator(reference.getParent()!.getParent()));
    }
    if (!Node.isArrayLiteralExpression(current) && !Node.isObjectLiteralExpression(current) && !Node.isPropertyAssignment(current) &&
        !Node.isSpreadElement(current) && !Node.isParenthesizedExpression(current) && !Node.isAsExpression(current) &&
        !Node.isSatisfiesExpression(current)) return true;
  }
  return true;
}

// `assumed` enables spreads of a conditional on process.env reads (`...(cond ? [A] : [])`, see envValue).
export function elements(nodes: readonly Node[], unknown: (node: Node) => void, flatten = false,
  assumed?: EnvAssumption): Node[] {
  const result: Node[] = [];
  const visit = (node: Node, active: Set<Node>, spread = Node.isSpreadElement(node)): void => {
    const resolved = value(Node.isSpreadElement(node) ? node.getExpression() : node);
    const test = spread && assumed && Node.isConditionalExpression(resolved) ? envValue(resolved.getCondition(), assumed) : undefined;
    if (test && Node.isConditionalExpression(resolved)) {
      // Only lists read nowhere else fold: one reversed, pushed to, reassigned or passed on anywhere stays unresolved.
      if (!unmutated(Node.isSpreadElement(node) ? node.getExpression() : node, listRead) || !unmutatedContainer(node)) return unknown(node);
      return visit(test.value ? resolved.getWhenTrue() : resolved.getWhenFalse(), active, true);
    }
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

export function array(node: Node | undefined, unknown: (node: Node) => void, assumed?: EnvAssumption) {
  if (!node) return [];
  const resolved = value(node);
  if (Node.isArrayLiteralExpression(resolved)) return elements(resolved.getElements(), unknown, false, assumed);
  unknown(node);
  return [];
}

// A function body boundary. ts-morph's isFunctionLikeDeclaration leaves out function expressions
// (`process.on('x', function () { ... })`), whose returns and branches stay inside the callback.
export function functionScope(node: Node | undefined) {
  return Node.isFunctionLikeDeclaration(node) || Node.isFunctionExpression(node);
}

export function conditional(node: Node, boundary: Node) {
  for (let parent = node.getParent(); parent && parent !== boundary; parent = parent.getParent()) {
    if (functionScope(parent) || ts.isIterationStatement(parent.compilerNode, false) ||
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

export type FunctionNode = import('ts-morph').FunctionDeclaration | import('ts-morph').ArrowFunction |
  import('ts-morph').FunctionExpression;

// A local function a decorator, provider factory or helper name refers to.
export function localFunction(node: Node | undefined): FunctionNode | undefined {
  const decl = definition(node);
  if (!decl || decl.getSourceFile().isDeclarationFile() || /[\\/]node_modules[\\/]/.test(decl.getSourceFile().getFilePath())) return;
  if (Node.isFunctionDeclaration(decl)) return decl.getBody() ? decl : undefined;
  const init = Node.isVariableDeclaration(decl) && decl.getVariableStatement()?.getDeclarationKind() === 'const' ?
    value(decl.getInitializer()) : undefined;
  if (Node.isArrowFunction(init) || Node.isFunctionExpression(init)) return init;
}

// The single expression a function returns. Leading const declarations are allowed; any other
// statement (branches, loops, calls) makes the result unknown.
export function returned(fn: FunctionNode | undefined): Node | undefined {
  if (!fn || fn.isAsync() || !Node.isArrowFunction(fn) && fn.isGenerator()) return;
  const body = fn.getBody();
  if (!body) return;
  if (!Node.isBlock(body)) return body;
  const statements = body.getStatements();
  const last = statements[statements.length - 1];
  if (!Node.isReturnStatement(last) || !statements.slice(0, -1).every(statement =>
    Node.isVariableStatement(statement) && statement.getDeclarationKind() === 'const')) return;
  return last.getExpression();
}

// A local function or a static method of a project class (`Loader.loadModules`) a call names. `this` in a static
// method is its class; a method the class does not declare is looked up on its project base classes.
export type Callable = FunctionNode | MethodDeclaration;
export function callable(callee: Node): Callable | undefined {
  if (!Node.isPropertyAccessExpression(callee)) return localFunction(callee);
  const object = value(callee.getExpression());
  let type = Node.isThisExpression(object) ? staticThis(object) : definition(object);
  // `const { XModule } = await import('./x')`: the class the binding's type names.
  if (Node.isBindingElement(type) && dynamicImport(value(type.getFirstAncestorByKind(SyntaxKind.VariableDeclaration)?.getInitializer()))) {
    type = object?.getType().getSymbol()?.getDeclarations()[0];
  }
  if (!Node.isClassDeclaration(type)) return;
  const method = staticMethod(type, callee.getName());
  return method?.getBody() ? method : undefined;
}

// The class `this` names inside one of its static methods.
function staticThis(node: Node) {
  const method = node.getFirstAncestor(parent => functionScope(parent) && !Node.isArrowFunction(parent));
  return Node.isMethodDeclaration(method) && method.isStatic() ? method.getParent() : undefined;
}

// A project class's static method, declared on it or inherited from a project base class.
export function staticMethod(type: import('ts-morph').ClassDeclaration, name: string): MethodDeclaration | undefined {
  for (let current: import('ts-morph').ClassDeclaration | undefined = type, depth = 0; current && depth < 8;
    current = current.getBaseClass(), depth++) {
    if (current.getSourceFile().isDeclarationFile() || /[\\/]node_modules[\\/]/.test(current.getSourceFile().getFilePath())) return;
    const method = current.getStaticMethod(name);
    if (method) return method;
  }
}

export type Arguments = Map<Node, Node[] | undefined>;

// Binds call arguments to a function's parameters. A rest parameter takes the remaining
// arguments; an omitted parameter takes its default value, or undefined (unbound).
export function bindArguments(fn: FunctionNode, args: readonly Node[]): Arguments | undefined {
  const params: Arguments = new Map();
  const parameters = fn.getParameters();
  const spreadAt = args.findIndex(arg => Node.isSpreadElement(arg));
  for (const [index, parameter] of parameters.entries()) {
    if (spreadAt !== -1 && spreadAt <= index) return;
    if (parameter.isRestParameter()) params.set(parameter, args.slice(index));
    else {
      const initializer = parameter.getInitializer();
      params.set(parameter, args[index] ? [args[index]] : initializer ? [initializer] : undefined);
    }
  }
  return params;
}

// Replaces top-level parameter references (and spreads of a rest parameter) with the bound
// call-site arguments. Returns undefined when a referenced parameter has no bound value.
export function substitute(nodes: readonly Node[], params: Arguments | undefined): Node[] | undefined {
  if (!params?.size) return [...nodes];
  const result: Node[] = [];
  for (const node of nodes) {
    const target = Node.isSpreadElement(node) ? node.getExpression() : node;
    const decl = Node.isIdentifier(target) ? definition(target) : undefined;
    if (!decl || !params.has(decl)) {
      result.push(node);
      continue;
    }
    const bound = params.get(decl);
    const rest = Node.isParameterDeclaration(decl) && decl.isRestParameter();
    if (!bound || rest !== Node.isSpreadElement(node)) return;
    result.push(...bound);
  }
  return result;
}
