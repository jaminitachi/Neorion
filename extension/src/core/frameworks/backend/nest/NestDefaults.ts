import { Node, SyntaxKind, type SourceFile } from 'ts-morph';
import { definition, functionScope, imported, prop } from './NestSyntax';
import { StartEnvironment } from '../StartEnvironment';

// Values of conditions at the default configuration: the environment the default start command gives (package.json
// scripts.start, see StartEnvironment) and the env files the code or ConfigModule loads, configuration at the defaults
// the code declares. `env` holds when an environment variable or configuration value was read (they may change it);
// `from` names the start script or env file that set a variable read.
type JsValue = undefined | null | boolean | number | string;
type Default = { value: JsValue; env: boolean; from?: string };
// Parameters bound by a followed function or method call, and the class `this` refers to in it.
type Context = { params: Map<Node, Default>; self?: Node };
export type Decision = { runs: boolean; text: string; at: Node };

const truthy = (value: JsValue) => !!value;
const sources = (...values: (Default | undefined)[]) => {
  const found = [...new Set(values.flatMap(value => value?.from ? value.from.split('; ') : []))];
  return found.length ? found.join('; ') : undefined;
};
const combine = (value: JsValue, ...parts: (Default | undefined)[]): Default =>
  ({ value, env: parts.some(part => part?.env), from: sources(...parts) });
const wrappers = (node: Node): Node => Node.isParenthesizedExpression(node) || Node.isAsExpression(node) ||
  Node.isNonNullExpression(node) || Node.isSatisfiesExpression(node) || Node.isTypeAssertion(node) ? wrappers(node.getExpression()) : node;
const outside = (node: Node) => node.getSourceFile().isDeclarationFile() || /[\\/]node_modules[\\/]/.test(node.getSourceFile().getFilePath());

export class NestDefaults {
  private envWritten?: boolean;
  private loaders?: (string | null)[];
  private configModule?: { files: string[]; schema?: Node; loads: Node[]; opaque: boolean };
  private readonly start: StartEnvironment;

  constructor(root: string, private readonly files: SourceFile[]) {
    this.start = new StartEnvironment(root);
  }

  // The guards between a registration and its function body, decided at the default configuration. Undefined when any
  // construct that makes the registration conditional is not an if statement whose condition is decided there.
  decisions(call: Node, boundary: Node): Decision[] | undefined {
    const found: Decision[] = [];
    let child: Node = call;
    for (let parent = call.getParent(); parent && parent !== boundary; child = parent, parent = parent.getParent()) {
      if (Node.isIfStatement(parent)) {
        if (child === parent.getExpression()) return;
        const condition = parent.getExpression();
        const decided = this.condition(condition);
        if (!decided) return;
        const then = child === parent.getThenStatement();
        const text = condition.getText().replace(/\s+/g, ' ') + (decided.from ? `; ${decided.from}` : '');
        found.push({ runs: then === decided.value, text: then ? text : `!(${text})`, at: condition });
        continue;
      }
      if (functionScope(parent) || Node.isIterationStatement(parent) || Node.isSwitchStatement(parent) || Node.isTryStatement(parent) ||
          Node.isConditionalExpression(parent) || Node.isBinaryExpression(parent) &&
          [SyntaxKind.AmpersandAmpersandToken, SyntaxKind.BarBarToken, SyntaxKind.QuestionQuestionToken].includes(parent.getOperatorToken().getKind())) return;
    }
    return found.length ? found : undefined;
  }

  // A condition decided at the default configuration, only when it depends on the environment or configuration.
  condition(node: Node): { value: boolean; from?: string } | undefined {
    try {
      const found = this.evaluate(node, 0, { params: new Map() });
      return found?.env ? { value: truthy(found.value), from: found.from } : undefined;
    } catch {
      return undefined;
    }
  }

  // Whether code puts values into the environment that cannot be read statically: writes to process.env, or an env
  // loader other than a dotenv call with literal paths.
  private codeWritten() {
    this.envWritten ??= this.files.some(file => file.getImportDeclarations().some(declaration =>
      /^(?:dotenv-flow|env-cmd|@dotenvx\/dotenvx)(?:\/|$)/.test(declaration.getModuleSpecifierValue())) ||
      /\bprocess\.env(?:\.\w+|\[[^\]\n]*\])\s*(?:=(?!=)|\?\?=|\|\|=)|Object\.assign\(\s*process\.env\b|\bprocess\.loadEnvFile\s*\(\s*[^)\s]/.test(file.getFullText()));
    return this.envWritten;
  }

  // Env files a dotenv loader in the code reads into the environment (`import 'dotenv/config'`, `dotenv.config()` and
  // `config({ path })` with literal paths, `process.loadEnvFile()`), in load order; null for one that is not literal.
  private dotenvFiles() {
    if (this.loaders) return this.loaders;
    const loaders: (string | null)[] = [];
    this.loaders = loaders;
    for (const file of this.files) {
      if (outside(file)) continue;
      for (const declaration of file.getImportDeclarations()) {
        if (/^dotenv\/config$/.test(declaration.getModuleSpecifierValue())) loaders.push('.env');
      }
      for (const call of file.getDescendantsOfKind(SyntaxKind.CallExpression)) {
        const callee = call.getExpression();
        const text = callee.getText();
        if (/^require$/.test(text) && /^['"]dotenv\/config['"]$/.test(call.getArguments()[0]?.getText() ?? '')) {
          loaders.push('.env');
          continue;
        }
        if (text === 'process.loadEnvFile' && !call.getArguments().length) {
          loaders.push('.env');
          continue;
        }
        const name = Node.isPropertyAccessExpression(callee) ? callee.getName() : text;
        if (name !== 'config' && name !== 'configDotenv') continue;
        const base = Node.isPropertyAccessExpression(callee) ? callee.getExpression() : callee;
        const fromDotenv = imported(Node.isPropertyAccessExpression(callee) ? base : callee, 'dotenv') !== undefined ||
          Node.isCallExpression(base) && /^require\(\s*['"]dotenv['"]\s*\)$/.test(base.getText());
        if (!fromDotenv) continue;
        const [options] = call.getArguments();
        if (!options) {
          loaders.push('.env');
          continue;
        }
        const path = Node.isObjectLiteralExpression(options) ? prop(options, 'path') : undefined;
        if (Node.isObjectLiteralExpression(options) && !path && options.getProperties().every(entry => Node.isPropertyAssignment(entry) &&
            !['processEnv', 'override'].includes(entry.getName()))) {
          loaders.push('.env');
          continue;
        }
        const paths = path && Node.isArrayLiteralExpression(path) ? path.getElements() : path ? [path] : [];
        if (!paths.length || prop(options as import('ts-morph').ObjectLiteralExpression, 'override')) loaders.push(null);
        for (const entry of paths) {
          loaders.push(Node.isStringLiteral(entry) || Node.isNoSubstitutionTemplateLiteral(entry) ? entry.getLiteralText() : null);
        }
      }
    }
    return loaders;
  }

  // An environment variable at the default configuration: set by the default start command, an env file the code or
  // ConfigModule loads, else unset. Undefined when another start script sets it or the code writes the environment.
  private env(name: string): Default | undefined {
    if (this.codeWritten()) return;
    const config = this.config();
    const files = [...this.dotenvFiles(), ...(config.opaque ? [null] : config.files)];
    const found = this.start.lookup(name, files);
    if (found.kind === 'unknown') return;
    if (found.kind === 'unset') return { value: undefined, env: true };
    return { value: found.value, env: true, from: `${name}=${found.value} from ${found.source}` };
  }

  // ConfigModule.forRoot options: the env files it reads (`.env` by default), a Joi validation schema, and the load
  // factories. Anything else that may change values (validate, a non-literal option) makes it opaque.
  private config() {
    if (this.configModule) return this.configModule;
    const config = { files: [] as string[], schema: undefined as Node | undefined, loads: [] as Node[], opaque: false };
    this.configModule = config;
    for (const file of this.files) {
      for (const call of file.getDescendantsOfKind(SyntaxKind.CallExpression)) {
        const callee = call.getExpression();
        if (!Node.isPropertyAccessExpression(callee) || !['forRoot', 'forRootAsync'].includes(callee.getName()) ||
            imported(callee.getExpression(), '@nestjs/config') !== 'ConfigModule') continue;
        if (callee.getName() === 'forRootAsync') {
          config.opaque = true;
          continue;
        }
        const [options] = call.getArguments();
        if (!options) {
          config.files.push('.env');
          continue;
        }
        if (!Node.isObjectLiteralExpression(options) || options.getProperties().some(entry => !Node.isPropertyAssignment(entry) &&
            !Node.isShorthandPropertyAssignment(entry))) {
          config.opaque = true;
          continue;
        }
        const ignore = prop(options, 'ignoreEnvFile');
        if (!ignore || ignore.getKind() !== SyntaxKind.TrueKeyword) {
          const paths = prop(options, 'envFilePath');
          const list = !paths ? ['.env'] : Node.isArrayLiteralExpression(paths) ? paths.getElements() : [paths];
          for (const entry of list) {
            if (typeof entry === 'string') config.files.push(entry);
            else if (Node.isStringLiteral(entry) || Node.isNoSubstitutionTemplateLiteral(entry)) config.files.push(entry.getLiteralText());
            else config.opaque = true;
          }
        }
        if (prop(options, 'validate')) config.opaque = true;
        const schema = prop(options, 'validationSchema');
        if (schema) {
          if (config.schema) config.opaque = true;
          config.schema = schema;
        }
        const load = prop(options, 'load');
        if (load) {
          if (!Node.isArrayLiteralExpression(load)) config.opaque = true;
          else config.loads.push(...load.getElements());
        }
      }
    }
    return config;
  }

  private evaluate(input: Node | undefined, depth: number, context: Context): Default | undefined {
    if (!input || depth > 12) return;
    const node = wrappers(input);
    switch (node.getKind()) {
      case SyntaxKind.TrueKeyword: return { value: true, env: false };
      case SyntaxKind.FalseKeyword: return { value: false, env: false };
      case SyntaxKind.NullKeyword: return { value: null, env: false };
      case SyntaxKind.StringLiteral: case SyntaxKind.NoSubstitutionTemplateLiteral:
        return { value: (node as import('ts-morph').StringLiteral).getLiteralText(), env: false };
      case SyntaxKind.NumericLiteral: return { value: Number(node.getText()), env: false };
    }
    if (Node.isPrefixUnaryExpression(node) && node.getOperatorToken() === SyntaxKind.ExclamationToken) {
      const inner = this.evaluate(node.getOperand(), depth + 1, context);
      return inner && { ...inner, value: !truthy(inner.value) };
    }
    if (Node.isConditionalExpression(node)) {
      const test = this.evaluate(node.getCondition(), depth + 1, context);
      const chosen = test && this.evaluate(truthy(test.value) ? node.getWhenTrue() : node.getWhenFalse(), depth + 1, context);
      return chosen && combine(chosen.value, test, chosen);
    }
    if (Node.isBinaryExpression(node)) return this.binary(node, depth, context);
    if (Node.isCallExpression(node)) return this.call(node, depth, context);
    if (Node.isIdentifier(node)) {
      const declaration = definition(node);
      if (node.getText() === 'undefined' && (!declaration || outside(declaration))) return { value: undefined, env: false };
      if (declaration && context.params.has(declaration)) return context.params.get(declaration);
      if (Node.isVariableDeclaration(declaration) && declaration.getVariableStatement()?.getDeclarationKind() === 'const' && !outside(declaration)) {
        return this.evaluate(declaration.getInitializer(), depth + 1, { params: new Map() });
      }
      return;
    }
    if (Node.isPropertyAccessExpression(node) || Node.isElementAccessExpression(node)) return this.access(node, depth, context);
  }

  private binary(node: import('ts-morph').BinaryExpression, depth: number, context: Context): Default | undefined {
    const operator = node.getOperatorToken().getKind();
    if (operator === SyntaxKind.InKeyword) {
      const key = this.evaluate(node.getLeft(), depth + 1, context);
      if (typeof key?.value !== 'string' || !this.processEnv(node.getRight())) return;
      const found = this.env(key.value);
      return found && { ...found, value: found.value !== undefined };
    }
    const left = this.evaluate(node.getLeft(), depth + 1, context);
    if (!left) return;
    if (operator === SyntaxKind.AmpersandAmpersandToken && !truthy(left.value) ||
        operator === SyntaxKind.BarBarToken && truthy(left.value) ||
        operator === SyntaxKind.QuestionQuestionToken && left.value !== undefined && left.value !== null) return left;
    const right = this.evaluate(node.getRight(), depth + 1, context);
    if (!right) return;
    switch (operator) {
      case SyntaxKind.AmpersandAmpersandToken: case SyntaxKind.BarBarToken: case SyntaxKind.QuestionQuestionToken:
        return combine(right.value, left, right);
      case SyntaxKind.EqualsEqualsEqualsToken: return combine(left.value === right.value, left, right);
      case SyntaxKind.ExclamationEqualsEqualsToken: return combine(left.value !== right.value, left, right);
      // Loose equality only between values of one type, or null and undefined.
      case SyntaxKind.EqualsEqualsToken: case SyntaxKind.ExclamationEqualsToken: {
        const nullish = (value: JsValue) => value === undefined || value === null;
        if (typeof left.value !== typeof right.value && !(nullish(left.value) && nullish(right.value))) {
          if (nullish(left.value) || nullish(right.value)) return combine(operator !== SyntaxKind.EqualsEqualsToken, left, right);
          return;
        }
        // eslint-disable-next-line eqeqeq
        const equal = left.value == right.value;
        return combine(operator === SyntaxKind.EqualsEqualsToken ? equal : !equal, left, right);
      }
    }
  }

  // `process.env` itself (the global, not a local named process).
  private processEnv(node: Node) {
    const target = wrappers(node);
    if (!Node.isPropertyAccessExpression(target) || target.getName() !== 'env') return false;
    const object = wrappers(target.getExpression());
    if (!Node.isIdentifier(object) || object.getText() !== 'process') return false;
    const declaration = definition(object);
    return !declaration || outside(declaration);
  }

  private key(node: Node, depth: number, context: Context) {
    if (Node.isPropertyAccessExpression(node)) return node.getName();
    if (Node.isElementAccessExpression(node)) {
      const key = this.evaluate(node.getArgumentExpression(), depth + 1, context);
      return typeof key?.value === 'string' ? key.value : undefined;
    }
  }

  private access(node: import('ts-morph').PropertyAccessExpression | import('ts-morph').ElementAccessExpression, depth: number, context: Context): Default | undefined {
    const key = this.key(node, depth, context);
    if (key === undefined) return;
    const object = node.getExpression();
    if (this.processEnv(object)) return this.env(key);
    // A value parsed from the environment by a schema: `cleanEnv(process.env, { X: bool({ default: false }) })`,
    // `schema.parse(process.env)`: the variable parsed by the field's type when set, else the field's declared default.
    const parsed = this.parsedEnvironment(object);
    if (parsed !== undefined) {
      const field = parsed && prop(parsed, key);
      const found = field && this.env(key);
      if (!found) return;
      if (found.value !== undefined) return this.coerce(field, found);
      const fallback = this.schemaDefault(field, depth);
      return fallback && { value: fallback.value, env: true };
    }
    const declaration = Node.isPropertyAccessExpression(node) ? definition(node.getNameNode()) ?? this.member(object, key) : undefined;
    if (!declaration || outside(declaration)) {
      // A property of an object a followed call returned.
      const base = this.evaluate(object, depth + 1, context);
      return base && typeof base.value === 'string' && key === 'length' ? { ...base, value: base.value.length } : undefined;
    }
    const self = Node.isThisExpression(wrappers(object)) ? context.self : declaration.getFirstAncestorByKind(SyntaxKind.ClassDeclaration);
    if (Node.isGetAccessorDeclaration(declaration)) {
      const result = this.body(declaration, new Map(), depth, self);
      return result && { ...result, env: true };
    }
    if (Node.isPropertyDeclaration(declaration)) {
      if (declaration.isStatic() && !declaration.isReadonly() || this.written(declaration)) return;
      return this.evaluate(declaration.getInitializer(), depth + 1, { params: new Map(), self });
    }
    if (Node.isPropertyAssignment(declaration)) {
      const holder = declaration.getParent();
      const variable = holder?.getParent();
      if (!Node.isVariableDeclaration(variable) || variable.getVariableStatement()?.getDeclarationKind() !== 'const' || this.written(declaration)) return;
      return this.evaluate(declaration.getInitializer(), depth + 1, { params: new Map() });
    }
    if (Node.isEnumMember(declaration)) return this.evaluate(declaration.getInitializer(), depth + 1, { params: new Map() });
  }

  // A member of the project class an untyped value holds: `const config = app.get(AppConfigService)` (or
  // `await app.resolve(...)`, `new AppConfigService(...)`), when the framework types are not available.
  private member(object: Node, name: string): Node | undefined {
    const target = wrappers(object);
    const declaration = Node.isIdentifier(target) ? definition(target) : undefined;
    if (!Node.isVariableDeclaration(declaration) || declaration.getVariableStatement()?.getDeclarationKind() !== 'const') return;
    let init = declaration.getInitializer() && wrappers(declaration.getInitializer()!);
    if (Node.isAwaitExpression(init)) init = wrappers(init.getExpression());
    let cls: Node | undefined;
    if (Node.isNewExpression(init)) cls = definition(init.getExpression());
    else if (Node.isCallExpression(init) && Node.isPropertyAccessExpression(init.getExpression()) &&
      ['get', 'resolve'].includes((init.getExpression() as import('ts-morph').PropertyAccessExpression).getName()) && init.getArguments().length === 1) {
      cls = definition(init.getArguments()[0]);
    }
    if (!Node.isClassDeclaration(cls) || outside(cls)) return;
    return cls.getGetAccessor(name) ?? cls.getMethod(name) ?? cls.getInstanceProperty(name);
  }

  // Whether code anywhere assigns a property with this declaration (outside a constructor's initialization of it).
  private written(declaration: Node) {
    const name = (declaration as import('ts-morph').PropertyDeclaration).getName();
    for (const file of this.files) {
      for (const binary of file.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
        const kind = binary.getOperatorToken().getKind();
        if (kind < SyntaxKind.FirstAssignment || kind > SyntaxKind.LastAssignment) continue;
        const left = wrappers(binary.getLeft());
        if ((Node.isPropertyAccessExpression(left) && left.getName() === name) || Node.isElementAccessExpression(left)) return true;
      }
    }
    return false;
  }

  // The schema object an expression parses the environment with, null when it parses it with an unknown schema, or
  // undefined when the expression is not such a parse.
  private parsedEnvironment(object: Node): Node | null | undefined {
    const declaration = Node.isIdentifier(wrappers(object)) ? definition(wrappers(object)) : undefined;
    if (!Node.isVariableDeclaration(declaration) || outside(declaration)) return;
    const init = declaration.getInitializer() && wrappers(declaration.getInitializer()!);
    if (!Node.isCallExpression(init)) return;
    const args = init.getArguments();
    const callee = init.getExpression();
    const resolve = (node: Node | undefined) => {
      const target = node && wrappers(node);
      const decl = Node.isIdentifier(target) ? definition(target) : undefined;
      const value = Node.isVariableDeclaration(decl) ? decl.getInitializer() : target;
      return value && wrappers(value);
    };
    if (imported(callee, 'envalid') === 'cleanEnv' && args[0] && this.processEnv(args[0])) {
      const spec = resolve(args[1]);
      return Node.isObjectLiteralExpression(spec) ? spec : null;
    }
    // zod: `schema.parse(process.env)`, with `schema = z.object({ ... })`.
    if (Node.isPropertyAccessExpression(callee) && ['parse', 'safeParse'].includes(callee.getName()) && args[0] && this.processEnv(args[0])) {
      if (callee.getName() === 'safeParse') return null;
      const schema = resolve(callee.getExpression());
      const shape = Node.isCallExpression(schema) && Node.isPropertyAccessExpression(schema.getExpression()) &&
        (schema.getExpression() as import('ts-morph').PropertyAccessExpression).getName() === 'object' ? resolve(schema.getArguments()[0]) : undefined;
      return Node.isObjectLiteralExpression(shape) ? shape : null;
    }
  }

  // The default a schema field declares: envalid `bool({ default: false })`, or a builder chain whose last call is
  // `.default(value)` (Joi, zod), possibly followed by `.describe()`/`.label()`.
  private schemaDefault(field: Node, depth: number): Default | undefined {
    let node = wrappers(field);
    if (Node.isCallExpression(node) && Node.isIdentifier(node.getExpression())) {
      const kind = imported(node.getExpression(), 'envalid');
      const options = node.getArguments()[0];
      if (!kind || !Node.isObjectLiteralExpression(options) || prop(options, 'devDefault') || !prop(options, 'default')) return;
      const value = this.evaluate(prop(options, 'default'), depth + 1, { params: new Map() });
      return value && { value: value.value, env: true, from: value.from };
    }
    while (Node.isCallExpression(node) && Node.isPropertyAccessExpression(node.getExpression()) &&
      ['describe', 'label', 'description'].includes((node.getExpression() as import('ts-morph').PropertyAccessExpression).getName())) {
      node = wrappers((node.getExpression() as import('ts-morph').PropertyAccessExpression).getExpression());
    }
    if (!Node.isCallExpression(node) || !Node.isPropertyAccessExpression(node.getExpression()) ||
        (node.getExpression() as import('ts-morph').PropertyAccessExpression).getName() !== 'default' || node.getArguments().length !== 1) return;
    const value = this.evaluate(node.getArguments()[0], depth + 1, { params: new Map() });
    if (!value) return;
    // A coerced or Joi boolean/number schema holds the default as written; a string default stays a string.
    return { value: value.value, env: true };
  }

  private call(node: import('ts-morph').CallExpression, depth: number, context: Context): Default | undefined {
    const callee = wrappers(node.getExpression());
    const args = node.getArguments();
    if (args.some(arg => Node.isSpreadElement(arg))) return;
    if (Node.isPropertyAccessExpression(callee)) {
      const method = callee.getName();
      const receiver = callee.getExpression();
      if (['toLowerCase', 'toUpperCase', 'trim'].includes(method) && !args.length) {
        const inner = this.evaluate(receiver, depth + 1, context);
        if (!inner) return;
        // `process.env.X.trim()` throws when X is unset; `process.env.X?.trim()` is undefined.
        if (inner.value === undefined && !callee.hasQuestionDotToken()) return;
        if (typeof inner.value !== 'string') return inner.value === undefined ? inner : undefined;
        const value = method === 'toLowerCase' ? inner.value.toLowerCase() : method === 'toUpperCase' ? inner.value.toUpperCase() : inner.value.trim();
        return { ...inner, value };
      }
      if (method === 'parse' && Node.isIdentifier(receiver) && receiver.getText() === 'JSON' && args.length === 1) {
        const inner = this.evaluate(args[0], depth + 1, context);
        if (typeof inner?.value !== 'string' || !/^(?:true|false|null|\d+)$/.test(inner.value)) return;
        return { ...inner, value: JSON.parse(inner.value) };
      }
      if (['get', 'getOrThrow'].includes(method) && this.configService(receiver)) {
        if (method === 'getOrThrow') return;
        return this.configValue(args, depth, context);
      }
    }
    if (Node.isIdentifier(callee) && ['Boolean', 'String', 'Number'].includes(callee.getText()) && args.length === 1) {
      const declaration = definition(callee);
      if (declaration && !outside(declaration)) return;
      const inner = this.evaluate(args[0], depth + 1, context);
      if (!inner) return;
      if (callee.getText() === 'Boolean') return { ...inner, value: truthy(inner.value) };
      if (callee.getText() === 'String') return { ...inner, value: String(inner.value) };
      return { ...inner, value: Number(inner.value) };
    }
    // A project function or method whose body is a single return, with parameters bound to the evaluated arguments.
    if (depth > 8) return;
    const declaration = Node.isPropertyAccessExpression(callee) ?
      definition(callee.getNameNode()) ?? this.member(callee.getExpression(), callee.getName()) : definition(callee);
    let fn: Node | undefined = declaration;
    if (Node.isVariableDeclaration(declaration) && declaration.getVariableStatement()?.getDeclarationKind() === 'const') fn = declaration.getInitializer();
    if (!fn || outside(fn) || !(Node.isFunctionDeclaration(fn) || Node.isArrowFunction(fn) || Node.isFunctionExpression(fn) || Node.isMethodDeclaration(fn))) return;
    if (fn.isAsync() || !Node.isArrowFunction(fn) && fn.isGenerator()) return;
    const params = new Map<Node, Default>();
    const parameters = fn.getParameters();
    for (const [index, parameter] of parameters.entries()) {
      if (parameter.isRestParameter() || !Node.isIdentifier(parameter.getNameNode())) return;
      const argument = args[index] ?? parameter.getInitializer();
      const bound = argument ? this.evaluate(argument, depth + 1, context) : { value: undefined, env: false };
      if (!bound) return;
      params.set(parameter, bound);
    }
    if (args.length > parameters.length) return;
    const self = Node.isMethodDeclaration(fn) ? Node.isPropertyAccessExpression(callee) && Node.isThisExpression(wrappers(callee.getExpression())) ?
      context.self : fn.getFirstAncestorByKind(SyntaxKind.ClassDeclaration) : undefined;
    return this.body(fn, params, depth, self);
  }

  private body(fn: Node, params: Map<Node, Default>, depth: number, self: Node | undefined): Default | undefined {
    const body = (fn as import('ts-morph').FunctionDeclaration).getBody?.();
    if (!body) return;
    if (!Node.isBlock(body)) return this.evaluate(body, depth + 1, { params, self });
    const statements = body.getStatements();
    if (statements.length !== 1 || !Node.isReturnStatement(statements[0])) return;
    return this.evaluate(statements[0].getExpression(), depth + 1, { params, self });
  }

  // A receiver typed as ConfigService from @nestjs/config (an injected constructor parameter or property).
  private configService(receiver: Node) {
    const target = wrappers(receiver);
    const declaration = Node.isPropertyAccessExpression(target) ? definition(target.getNameNode()) : definition(target);
    if (!declaration || !(Node.isParameterDeclaration(declaration) || Node.isPropertyDeclaration(declaration) || Node.isVariableDeclaration(declaration))) return false;
    const typeNode = declaration.getTypeNode();
    const name = Node.isTypeReference(typeNode) ? typeNode.getTypeName() : undefined;
    if (name && imported(name, '@nestjs/config') === 'ConfigService') return true;
    const init = Node.isVariableDeclaration(declaration) ? declaration.getInitializer() : undefined;
    return !!init && Node.isCallExpression(init) && /\.get\(\s*ConfigService\s*\)$/.test(init.getText()) &&
      imported(init.getArguments()[0], '@nestjs/config') === 'ConfigService';
  }

  // ConfigService.get(key[, default]): a validation schema default, else the environment (unset), else a value of a
  // load factory, else the default argument.
  private configValue(args: Node[], depth: number, context: Context): Default | undefined {
    const key = args[0] && this.evaluate(args[0], depth + 1, context);
    if (typeof key?.value !== 'string' || args.length > 2) return;
    const config = this.config();
    if (config.opaque) return;
    const options = args[1] && wrappers(args[1]);
    // `get(key, { infer: true })` is an options object, not a default.
    const fallback = options && !Node.isObjectLiteralExpression(options) ? this.evaluate(options, depth + 1, context) :
      { value: undefined, env: false };
    if (!fallback) return;
    const variable = this.env(key.value);
    if (!variable) return;
    let field: Node | undefined;
    if (config.schema) {
      const schema = wrappers(config.schema);
      const declaration = Node.isIdentifier(schema) ? definition(schema) : undefined;
      const value = Node.isVariableDeclaration(declaration) ? wrappers(declaration.getInitializer()!) : schema;
      const shape = Node.isCallExpression(value) && /\.object$/.test(value.getExpression().getText()) ? wrappers(value.getArguments()[0]) : undefined;
      if (!Node.isObjectLiteralExpression(shape)) return;
      field = prop(shape, key.value);
    }
    // A variable set by the start command or an env file: as the validation schema converts it, else the string.
    if (variable.value !== undefined) return field ? this.coerce(field, variable) : variable;
    if (field) {
      const found = this.schemaDefault(field, depth);
      if (found) return { value: found.value, env: true };
      // A default that cannot be read, or a required key, leaves the value unknown.
      if (/\.(?:required|default|when|empty)\s*\(/.test(field.getText())) return;
    }
    for (const load of config.loads) {
      const found = this.loaded(load, key.value, depth);
      if (found === null) return;
      if (found && found.value !== undefined) return { ...found, env: true };
    }
    return { value: fallback.value, env: true };
  }

  // A variable's string as a schema field parses it (Joi, envalid, zod). Undefined when the conversion is not known.
  private coerce(field: Node, variable: Default): Default | undefined {
    const raw = String(variable.value);
    const text = field.getText().replace(/\s+/g, '');
    const kind = /^(?:Joi\.|joi\.)?(\w+)\(/.exec(text)?.[1];
    const zod = /^z\.(coerce\.)?(\w+)\(/.exec(text);
    const boolean = (value: string) => /^(?:true|1|yes|on|t)$/i.test(value) ? true : /^(?:false|0|no|off|f)$/i.test(value) ? false : undefined;
    let value: JsValue | null | undefined;
    if (zod) {
      if (['string', 'enum', 'literal'].includes(zod[2]) && !zod[1]) value = raw;
      else if (zod[1] && zod[2] === 'boolean') value = raw !== '';
      else if (zod[1] && zod[2] === 'number') value = raw.trim() === '' || Number.isNaN(Number(raw)) ? undefined : Number(raw);
      else return;
    } else if (kind === 'string' || kind === 'str' || kind === 'url' || kind === 'host' || kind === 'email') value = raw;
    else if (kind === 'boolean' || kind === 'bool') value = /^Joi/i.test(text) ? /^(?:true|false)$/i.test(raw) ? raw.toLowerCase() === 'true' : undefined : boolean(raw);
    else if (kind === 'number' || kind === 'num' || kind === 'port') value = raw.trim() === '' || Number.isNaN(Number(raw)) ? undefined : Number(raw);
    else return;
    return value === undefined ? undefined : { ...variable, value };
  }

  // A key of a load factory: `() => ({ ... })`, or `registerAs('ns', () => ({ ... }))` for 'ns.key'. Null when unknown.
  private loaded(load: Node, key: string, depth: number): Default | null | undefined {
    let target = wrappers(load);
    if (Node.isIdentifier(target)) {
      const declaration = definition(target);
      if (Node.isFunctionDeclaration(declaration)) target = declaration;
      else if (Node.isVariableDeclaration(declaration) && declaration.getInitializer()) target = wrappers(declaration.getInitializer()!);
      else if (Node.isExportAssignment(declaration)) target = wrappers(declaration.getExpression());
      else return null;
    }
    let path = key.split('.');
    if (Node.isCallExpression(target) && imported(target.getExpression(), '@nestjs/config') === 'registerAs') {
      const [namespace, factory] = target.getArguments();
      const name = namespace && this.evaluate(namespace, depth + 1, { params: new Map() });
      if (typeof name?.value !== 'string' || !factory) return null;
      if (path[0] !== name.value) return undefined;
      path = path.slice(1);
      target = wrappers(factory);
    }
    if (!(Node.isArrowFunction(target) || Node.isFunctionExpression(target) || Node.isFunctionDeclaration(target)) || target.getParameters().length) return null;
    const body = target.getBody();
    let object: Node | undefined = Node.isBlock(body) ? undefined : body && wrappers(body);
    if (Node.isBlock(body)) {
      const statements = body.getStatements();
      if (statements.length !== 1 || !Node.isReturnStatement(statements[0])) return null;
      object = statements[0].getExpression() && wrappers(statements[0].getExpression()!);
    }
    for (const segment of path) {
      if (!Node.isObjectLiteralExpression(object) || object.getProperties().some(entry => Node.isSpreadAssignment(entry))) return null;
      const next = prop(object, segment);
      if (!next) return undefined;
      object = wrappers(next);
    }
    return object ? this.evaluate(object, depth + 1, { params: new Map() }) ?? null : null;
  }
}
