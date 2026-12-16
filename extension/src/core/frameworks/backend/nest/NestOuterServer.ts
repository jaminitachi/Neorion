import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { Node, SyntaxKind, ts, type CallExpression, type SourceFile, type VariableDeclaration } from 'ts-morph';
import { joinPath } from '../PathMatch';
import { unresolvedImport } from './NestTsconfig';
import { callable, conditional, type Callable, definition, envValue, functionScope, imported, listRead, literal, member, unmutated, value } from './NestSyntax';
import type { NestModel } from './NestModel';
import type { Site } from '../BackendTypes';

// A layer group on the outer Express server: a `use` mount (prefix match) or a route (`exact`, one method or '*').
// `assumes`: the env-default note deciding whether a literal-path route is registered, reported for the requests it
// matches (`site` names a route left out at the defaults, which has no layer).
export type OuterMount = { path?: string; ids: number[]; method?: string; exact?: boolean; assumes?: string; site?: Site };

const normalizeEntry = (file: string) => file.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\.[cm]?[jt]sx?$/, '');

function readText(file: string) {
  try {
    const info = statSync(file, { throwIfNoEntry: false });
    return info?.isFile() && info.size < 256_000 ? readFileSync(file, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

function listDir(directory: string) {
  try {
    return readdirSync(directory).sort();
  } catch {
    return [];
  }
}

// ---- Entry selection -------------------------------------------------------------------------------------------

type Bundle = { config: string; entries: { name: string; file: string }[]; filename: string };

const propName = (name: ts.PropertyName) => ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : '';
const field = (object: ts.Node | undefined, names: string[]) => {
  if (!object || !ts.isObjectLiteralExpression(object)) return;
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && names.includes(propName(property.name))) return property.initializer;
  }
};
const text = (node: ts.Node | undefined) =>
  node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;

// Production bundler configs at the project root (webpack, rspack, esbuild, vite-node style): the object literal with
// an `entry`/`entryPoints` field. A config whose entry is not made of string literals (`process.env.ENTRYPOINT`) or
// whose mode is 'development' builds no production entry. A file holding several such objects (`[devConfig,
// prodConfig]`) is not decided and is listed in `unmatched`.
function bundlerConfigs(root: string, unmatched: string[]): Bundle[] {
  const bundles: Bundle[] = [];
  for (const name of listDir(root)) {
    if (!/\.config\.[cm]?[jt]s$/.test(name)) continue;
    const source = readText(join(root, name));
    if (!source || !/\bentry(?:Points)?\b/.test(source)) continue;
    const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
    const configs: ts.ObjectLiteralExpression[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isObjectLiteralExpression(node) && field(node, ['entry', 'entryPoints'])) configs.push(node);
      else ts.forEachChild(node, visit);
    };
    visit(file);
    if (configs.length > 1) {
      unmatched.push(name);
      continue;
    }
    const config = configs[0];
    if (!config || text(field(config, ['mode'])) === 'development') continue;
    const entry = field(config, ['entry', 'entryPoints'])!;
    const entries: Bundle['entries'] = [];
    const strings = (node: ts.Node) => ts.isArrayLiteralExpression(node) && node.elements.every(element => text(element) !== undefined) ?
      node.elements.map(element => text(element)!) : undefined;
    let literalOnly = true;
    if (text(entry) !== undefined) entries.push({ name: 'main', file: text(entry)! });
    else if (strings(entry)) {
      for (const item of strings(entry)!) entries.push({ name: basename(normalizeEntry(item)), file: item });
    } else if (ts.isObjectLiteralExpression(entry)) {
      for (const property of entry.properties) {
        const initializer = ts.isPropertyAssignment(property) ? property.initializer : undefined;
        const target = initializer && (text(initializer) ?? strings(initializer)?.at(-1) ?? text(field(initializer, ['import'])));
        if (target === undefined) literalOnly = false;
        else entries.push({ name: propName((property as ts.PropertyAssignment).name), file: target });
      }
    } else literalOnly = false;
    if (!literalOnly || !entries.length) continue;
    const output = field(config, ['output']);
    const outfile = text(field(config, ['outfile']));
    const filename = text(field(output, ['filename', 'entryFileNames'])) ?? (outfile !== undefined ? basename(outfile) : '[name].js');
    bundles.push({ config: name, entries, filename });
  }
  return bundles;
}

// Runtime options that take the next token as their value (`node -r dotenv/config`, `ts-node -P tsconfig.json`).
const valueOptions = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-e', '--eval', '-p', '--print',
  '--env-file', '--inspect-port', '--title', '--conditions', '-C', '-P', '--project', '--tsconfig', '-O', '--compiler-options']);

// The file a start command runs: the first operand after node/ts-node/tsx (options and their values skipped), when it
// names a script (an extension or a directory part; Node resolves `node dist/main` to dist/main.js).
function runToken(line: string) {
  const command = /(?:^|[\s;&|(])(?:node|ts-node|tsx)\s+([^;&|\n]*)/.exec(line.replace(/[[\]",']/g, ' '));
  const tokens = command?.[1].trim().split(/\s+/).filter(Boolean) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.startsWith('-') || token === 'watch') {
      if (valueOptions.has(token)) i++;
      continue;
    }
    return /^[\w@~./-]+\.[cm]?[jt]s$/.test(token) || token.includes('/') ? token : undefined;
  }
}

// Start commands: package.json `main` and start scripts, and `node <file>` in root or deploy-directory shell scripts and
// Dockerfiles. `inputs` lists the script files read (not otherwise tracked by the project snapshot).
function runTargets(root: string, inputs: string[]) {
  const targets: { target: string; by: string }[] = [];
  let pkg: any = {};
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    // no package.json
  }
  for (const key of ['start:prod', 'start:production', 'start']) {
    const script = pkg?.scripts?.[key];
    const target = typeof script === 'string' ? runToken(script) : undefined;
    if (target) targets.push({ target, by: `package.json scripts.${key}` });
  }
  if (typeof pkg?.main === 'string') targets.push({ target: pkg.main, by: 'package.json main' });
  for (const directory of ['', 'docker', 'scripts', 'bin', 'deploy']) {
    for (const name of listDir(join(root, directory))) {
      if (!/^Dockerfile|\.sh$/.test(name)) continue;
      const file = directory ? `${directory}/${name}` : name;
      const source = readText(join(root, file));
      if (source === undefined) continue;
      inputs.push(join(root, file));
      for (const line of source.split('\n')) {
        if (/^\s*#/.test(line)) continue;
        const target = runToken(line);
        if (target) targets.push({ target, by: file });
      }
    }
  }
  return targets;
}

// The production entry of the process serving HTTP. Candidates come from production bundler configs, start commands,
// nest-cli.json and src/main.ts; only files that create a server and listen remain (a library entry that re-exports
// is never one). Preferred: a bundler entry whose output file a start command runs, then a production bundler entry,
// then the first remaining start command, nest-cli.json or src/main.ts candidate.
// `unmatched` lists the production hints (start commands, bundler configs) that name no source file; with any, a
// start command, nest-cli.json or default candidate may not be the file production runs.
export function selectEntry(root: string, files: SourceFile[]): { file?: SourceFile; label?: string; inputs: string[]; unsure?: string } {
  const inputs: string[] = [];
  const unmatched: string[] = [];
  const byName = new Map(files.map(file => [normalizeEntry(relative(root, file.getFilePath())), file]));
  const sourceFor = (target: string) => {
    const name = normalizeEntry(target);
    return byName.get(name) ?? (name.startsWith('dist/') ? byName.get(`src/${name.slice(5)}`) ?? byName.get(name.slice(5)) : undefined);
  };
  const candidates: { file: SourceFile; rank: number; label: string }[] = [];
  const targets = runTargets(root, inputs);
  for (const bundle of bundlerConfigs(root, unmatched)) {
    for (const entry of bundle.entries) {
      const file = sourceFor(entry.file);
      if (!file) {
        unmatched.push(`${bundle.config} ${entry.file}`);
        continue;
      }
      const output = basename(bundle.filename.replace(/\[name\]/g, entry.name));
      const runner = targets.find(({ target }) => basename(target) === output);
      candidates.push({ file, rank: runner ? 0 : 1, label: `${bundle.config}${runner ? `; run by ${runner.by}` : ''}` });
    }
  }
  const outputs = new Set(candidates.map(candidate => candidate.label));
  for (const { target, by } of targets) {
    const file = sourceFor(target);
    if (file) candidates.push({ file, rank: 2, label: by });
    // A start command running a bundler output is matched through its bundle.
    else if (![...outputs].some(label => label.endsWith(`run by ${by}`))) unmatched.push(`${by} ${target}`);
  }
  try {
    const cli = JSON.parse(readFileSync(join(root, 'nest-cli.json'), 'utf8'));
    const file = sourceFor(join(typeof cli?.sourceRoot === 'string' ? cli.sourceRoot : 'src', typeof cli?.entryFile === 'string' ? cli.entryFile : 'main'));
    if (file) candidates.push({ file, rank: 2, label: 'nest-cli.json' });
  } catch {
    // no nest-cli.json
  }
  const main = byName.get('src/main');
  if (main) candidates.push({ file: main, rank: 3, label: 'default' });
  const serving = candidates.filter(({ file }) => {
    const source = file.getFullText();
    return /\.listen\s*\(/.test(source) && /\bexpress\s*\(|NestFactory\s*\.\s*create\b|createServer\s*\(/.test(source);
  });
  const best = serving.sort((a, b) => a.rank - b.rank)[0];
  const unsure = best && best.rank >= 2 && unmatched.length ? unmatched[0] : undefined;
  return best ? { file: best.file, label: `${normalizeEntry(relative(root, best.file.getFilePath()))}${extension(best.file)} (${best.label})`, inputs, unsure } :
    { inputs };
}

const extension = (file: SourceFile) => /\.[cm]?[jt]sx?$/.exec(file.getFilePath())?.[0] ?? '';

// ---- Outer server ----------------------------------------------------------------------------------------------

// Express application methods that only configure settings or start the server (express lib/application.js).
const inertMethods = new Set(['set', 'enable', 'disable', 'engine', 'listen']);
const routeMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'all']);
const shallow = (node: Node | undefined): Node | undefined => Node.isParenthesizedExpression(node) || Node.isAsExpression(node) ||
  Node.isSatisfiesExpression(node) || Node.isNonNullExpression(node) ? shallow(node.getExpression()) : node;

// `const server = express()` (default or namespace import of express), not exported.
function expressServer(node: Node | undefined) {
  const decl = definition(node);
  if (!Node.isVariableDeclaration(decl) || decl.getVariableStatement()?.getDeclarationKind() !== 'const' ||
      decl.getVariableStatement()?.isExported()) return;
  const init = value(decl.getInitializer());
  const target = Node.isCallExpression(init) && !init.getArguments().length ? init.getExpression().getSymbol()?.getDeclarations()[0] : undefined;
  if ((Node.isImportClause(target) || Node.isNamespaceImport(target)) &&
      target.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue() === 'express') return decl;
}

// The package a handler's callee is imported from, when it is not a project file.
function libraryOf(callee: Node | undefined) {
  const root = Node.isPropertyAccessExpression(callee) ? callee.getExpression() : callee;
  const decl = root?.getSymbol()?.getDeclarations()[0];
  if (!Node.isImportSpecifier(decl) && !Node.isImportClause(decl) && !Node.isNamespaceImport(decl)) return;
  const path = decl.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue() ?? '';
  const target = definition(root);
  const local = target && !target.getSourceFile().isDeclarationFile() && !/[\\/]node_modules[\\/]/.test(target.getSourceFile().getFilePath());
  return path.startsWith('.') || path.startsWith('/') || local ? undefined : path;
}

// Calls registering on `node`'s const (`r.use(auth)`, `r.get(...)`) in the scope declaring it: a router of its own.
function registersOn(node: Node | undefined) {
  const decl = Node.isIdentifier(shallow(node)) ? definition(shallow(node)) : undefined;
  if (!Node.isVariableDeclaration(decl) || !Node.isIdentifier(decl.getNameNode())) return false;
  const name = decl.getName();
  const scope = decl.getFirstAncestor(functionScope) ?? decl.getSourceFile();
  return scope.getDescendantsOfKind(SyntaxKind.Identifier).some(reference => reference.getText() === name &&
    ['use', 'route', ...routeMethods].includes(member(reference.getParentIfKind(SyntaxKind.PropertyAccessExpression))?.getName() ?? '') &&
    member(reference.getParentIfKind(SyntaxKind.PropertyAccessExpression))?.getExpression() === reference && definition(reference) === decl);
}

// A package import that resolves nowhere while tsconfig `paths` are in effect (`~/generated/router` not yet built).
function unresolvedLibrary(callee: Node | undefined) {
  const root = Node.isPropertyAccessExpression(callee) ? callee.getExpression() : callee;
  const importDecl = root?.getSymbol()?.getDeclarations()[0]?.getFirstAncestorByKind(SyntaxKind.ImportDeclaration);
  return !!importDecl && unresolvedImport(importDecl);
}

// `express.Router()`, `Router()` or `express()`, another package's router factory (`PromiseRouter()`), or a const
// that has handlers registered on it: a router holding layers of its own that are not indexed.
function subRouter(node: Node | undefined) {
  if (registersOn(node)) return true;
  const init = value(node);
  if (!Node.isCallExpression(init)) return false;
  const callee = init.getExpression();
  const name = Node.isPropertyAccessExpression(callee) ? callee.getName() : undefined;
  const library = libraryOf(callee);
  if (library && library !== 'express' && /router/i.test(`${library} ${callee.getText()}`)) return true;
  if (library !== 'express') return false;
  return name ? name === 'Router' : imported(callee, 'express') === 'Router' || !Node.isPropertyAccessExpression(callee) &&
    !imported(callee, 'express');
}

// Whether the first argument of a multi-argument `use` is a mount path: true when string typed, or untyped and not a
// call or handler; undefined for an untyped call result (a mount path or a handler factory); false for a handler.
function pathLike(node: Node): boolean | undefined {
  const resolved = value(node);
  if (Node.isArrowFunction(resolved) || Node.isFunctionExpression(resolved) || Node.isFunctionDeclaration(definition(node))) return false;
  const stringy = (type: import('ts-morph').Type): boolean => type.isString() || type.isStringLiteral() || type.isTemplateLiteral() ||
    type.getSymbol()?.getName() === 'RegExp' || type.isUnion() && type.getUnionTypes().every(stringy) ||
    type.isArray() && stringy(type.getArrayElementTypeOrThrow());
  const type = node.getType();
  if (stringy(type)) return true;
  if (!type.isAny() && !type.isUnknown()) return false;
  return Node.isCallExpression(resolved) || Node.isNewExpression(resolved) ? undefined : true;
}

// Whether `call` runs when its enclosing `if` chain is evaluated at the run environment defaults (see envValue):
// true, false (a branch not taken) or undefined (a branch or other conditional construct not decided).
function branchRuns(call: Node, boundary: Node, assumed: Set<string>): boolean | undefined {
  let child: Node = call;
  for (let parent = call.getParent(); parent && parent !== boundary; child = parent, parent = parent.getParent()) {
    if (Node.isIfStatement(parent) && child !== parent.getExpression()) {
      const test = envValue(parent.getExpression(), (name, _node, assignment) =>
        assumed.add(assignment ? `${name}=${assignment.value}` : `${name} unset`));
      if (!test) return undefined;
      if (!!test.value !== (child === parent.getThenStatement())) return false;
    } else if (conditional(child, parent.getParent() ?? parent)) {
      // `switch`, `&&`/`||`/`??`, `? :`, `try`, loops and nested functions: not decided.
      return undefined;
    }
  }
  return true;
}

type Registration = { call: CallExpression; method: string; via: string; boundary: Node };

// Layers of the outer server's registrations, in registration order.
function mounts(registrations: Registration[], model: NestModel): OuterMount[] {
  const result: OuterMount[] = [];
  const assume = (assumed: Set<string>, consequence: string, node: Node) => {
    if (!assumed.size) return;
    const site = model.site(node);
    model.notes.add(`# assumes ${[...assumed].join(', ')} -> ${consequence} (${site.file}:${site.line}; env may override)`);
    model.issue('env default assumed', node);
  };
  for (const { call, method, via, boundary } of registrations) {
    const args = call.getArguments();
    const route = routeMethods.has(method);
    const receiver = member(call.getExpression())!.getExpression().getText();
    const branchAssumed = new Set<string>();
    const runs = branchRuns(call, boundary, branchAssumed);
    // A path an env read decides at its default.
    const pathAssumed = new Set<string>();
    const literalPath = literal(args[0]);
    const folded = literalPath === undefined && args.length > 1 ?
      envValue(args[0], (name, _node, assignment) => pathAssumed.add(assignment ? `${name}=${assignment.value}` : `${name} unset`)) : undefined;
    const path = literalPath ?? (typeof folded?.value === 'string' && pathAssumed.size ? folded.value : undefined);
    const label = `${receiver}.${method}`;
    const routeMethod = method === 'all' ? '*' : method.toUpperCase();
    // A literal-path route matters only to the requests it matches: its assumption is reported for those (see analyzeNest).
    const routeNote = (consequence: string) => {
      const site = model.site(call);
      return branchAssumed.size ? `# assumes ${[...branchAssumed].join(', ')} -> ${label} ${consequence} (${site.file}:${site.line}; env may override)` :
        undefined;
    };
    if (runs === false) {
      // A registration that would matter (a mount, or a route whose path is not a literal) left out at the defaults.
      if (!route || literalPath === undefined) assume(branchAssumed, `${label} not registered`, call);
      else if (branchAssumed.size) {
        result.push({ path: literalPath, ids: [], method: routeMethod, exact: true, assumes: routeNote('not registered'), site: model.site(call) });
      }
      continue;
    }
    let cond = runs === undefined;
    if (runs && (!route || literalPath === undefined)) assume(branchAssumed, `${label} registered`, call);
    let handlers = args;
    if (path !== undefined) {
      handlers = args.slice(1);
      if (literalPath === undefined) assume(pathAssumed, `${receiver}.${method} path ${JSON.stringify(path)}`, args[0]);
      if (/[+*?()[\]{}]/.test(path)) {
        model.issue(`outer server.${method} path binding unresolved: ${path}`, args[0]);
        if (route) continue;
        cond = true;
      }
    } else if (route) {
      // A route answers only its own path; an unknown one may answer any request.
      model.issue(`outer server route path unresolved: ${args[0]?.getText().slice(0, 60) ?? method}`, call);
      continue;
    } else if (args.length > 1 && pathLike(args[0]) === true) {
      model.issue(`outer server.use path unresolved: ${args[0].getText().slice(0, 60)}`, args[0]);
      handlers = args.slice(1);
      cond = true;
    } else if (args.length > 1 && pathLike(args[0]) === undefined) {
      // An untyped call result may be a mount path (`config.get('mount')`) or a handler: every argument stays conditional.
      model.issue(`outer server.use path or handler unresolved: ${args[0].getText().slice(0, 60)}`, args[0]);
      cond = true;
    }
    // A conditional route is reported only for the requests it matches (see analyzeNest).
    if (cond && !route) model.issue('conditional outer server registration', call);
    // A const handler list is its literal only while it is just read (`server.use(list)`, `[...list]`); `list.push(x)` or
    // any other use may add handlers out of sight.
    const listUse = (reference: Node) => listRead(reference) || Node.isCallExpression(reference.getParent()) &&
      (reference.getParent() as CallExpression).getArguments().includes(reference) &&
      ['use', ...routeMethods].includes(member((reference.getParent() as CallExpression).getExpression())?.getName() ?? '');
    const flat = (nodes: Node[]): Node[] => nodes.flatMap(node => {
      const resolved = value(node);
      if (!Node.isArrayLiteralExpression(resolved)) return [node];
      if (resolved !== shallow(node) && !unmutated(node, listUse)) {
        model.issue(`outer server handler list unresolved: ${node.getText().slice(0, 60)}`, node);
        cond = true;
      }
      return flat(resolved.getElements());
    });
    const evidence = route || path !== undefined && joinPath(path) !== '/' || literalPath === undefined && path !== undefined ?
      `${via} ${JSON.stringify(path)}` : via;
    const ids = flat(handlers).map(handler => outerLayer(handler, evidence, cond, model));
    if (route) {
      result.push({ path, ids, method: routeMethod, exact: true, assumes: runs && literalPath !== undefined ? routeNote('registered') : undefined,
        site: model.site(call) });
    }
    else result.push({ path: path === undefined || joinPath(path) === '/' ? undefined : path, ids });
  }
  return result;
}

// Whether a project function returns only request handlers: function expressions or package calls that are not routers.
function returnsHandler(fn: Node | undefined) {
  if (!fn || !(Node.isFunctionDeclaration(fn) || Node.isArrowFunction(fn) || Node.isFunctionExpression(fn) || Node.isMethodDeclaration(fn))) return false;
  const body = fn.getBody();
  if (!body) return false;
  const results = Node.isBlock(body) ? body.getDescendantsOfKind(SyntaxKind.ReturnStatement)
    .filter(statement => statement.getFirstAncestor(functionScope) === fn).map(statement => statement.getExpression()) : [body];
  return results.length > 0 && results.every(result => {
    const resolved = value(result);
    return Node.isArrowFunction(resolved) || Node.isFunctionExpression(resolved) ||
      Node.isCallExpression(resolved) && !!libraryOf(resolved.getExpression()) && !unresolvedLibrary(resolved.getExpression()) &&
      !subRouter(resolved) && !subRouter(result);
  });
}

function outerLayer(handler: Node, via: string, cond: boolean, model: NestModel) {
  const resolved = value(handler);
  const invocation = Node.isCallExpression(resolved) ? resolved : undefined;
  const callee = invocation ? invocation.getExpression() : handler;
  const decl = definition(callee);
  const library = libraryOf(callee);
  const compact = (node: Node) => node.getText().replace(/\s+/g, ' ');
  let name: string;
  let call: string | undefined;
  if (Node.isArrowFunction(resolved) || Node.isFunctionExpression(resolved)) {
    const params = `(${resolved.getParameters().map(compact).join(', ')})`;
    name = Node.isArrowFunction(resolved) ? `${params} => {...}` : `function${resolved.getName() ? ' ' + resolved.getName() : ''}${params} {...}`;
  } else {
    name = compact(callee);
    call = invocation && `(${invocation.getArguments().map(compact).join(', ')})`;
  }
  // A project function called here (`server.use(createRouter())`) is known only when it returns handlers.
  const known = Node.isArrowFunction(resolved) || Node.isFunctionExpression(resolved) || !invocation && Node.isFunctionDeclaration(decl) ||
    !!library && !subRouter(resolved) || !!invocation && !library && returnsHandler(callable(callee));
  if (subRouter(resolved) || subRouter(handler)) model.issue(`outer server sub-router unresolved: ${compact(handler).slice(0, 60)}`, handler);
  else if (library && unresolvedLibrary(callee)) model.issue(`outer server middleware import unresolved: ${library}`, handler);
  else if (!known) model.issue(`outer server handler unresolved: ${compact(handler).slice(0, 60)}`, handler);
  const defSite = decl && !library && !decl.getSourceFile().isDeclarationFile() && !Node.isParameterDeclaration(decl) &&
    !Node.isArrowFunction(resolved) && !Node.isFunctionExpression(resolved) ? model.site(decl) : undefined;
  return model.add({
    ...model.site(handler), kind: 'middleware', scope: 'app', name, call,
    def: defSite && [defSite.file, defSite.line], via: ['outer server', via, ...library ? [`library ${library}`] : []],
    flags: cond ? ['cond'] : undefined
  });
}

// The module-level statement whose execution reaches `node`, following the function boundaries that run once:
// an immediately invoked function, a function declaration called once, and the callback of `server.listen`.
// `deferred` when one of them runs it after the module body finishes (a listen callback).
function moduleReach(node: Node, server: VariableDeclaration, calls: CallExpression[]) {
  let deferred = false;
  for (let depth = 0; depth < 8; depth++) {
    const fn = node.getFirstAncestor(functionScope);
    if (!fn) return conditional(node, node.getSourceFile()) ? undefined : { statement: node.getParentWhile(parent => !Node.isSourceFile(parent))!, deferred };
    if (conditional(node, fn)) return;
    let up: Node = fn;
    while (Node.isParenthesizedExpression(up.getParent())) up = up.getParent()!;
    const parent = up.getParent();
    if (Node.isCallExpression(parent) && parent.getExpression() === up) {
      node = parent;
      continue;
    }
    const access = Node.isCallExpression(parent) ? member(parent.getExpression()) : undefined;
    if (Node.isCallExpression(parent) && access?.getName() === 'listen' && parent.getArguments().at(-1) === fn &&
        definition(access.getExpression()) === server) {
      deferred = true;
      node = parent;
      continue;
    }
    if (Node.isFunctionDeclaration(fn)) {
      const invocations = calls.filter(call => call.getSourceFile() === fn.getSourceFile() && definition(call.getExpression()) === fn);
      if (invocations.length !== 1) return;
      node = invocations[0];
      continue;
    }
    return;
  }
}

// The call chain `<app>.getHttpAdapter().getInstance()` a function returns as its last statement, when `<app>` holds
// `factory`. Returns the two calls.
function returnedInstance(fn: Node, factory: CallExpression) {
  if (!(Node.isFunctionDeclaration(fn) || Node.isArrowFunction(fn) || Node.isFunctionExpression(fn) || Node.isMethodDeclaration(fn))) return;
  const body = fn.getBody();
  const last = Node.isBlock(body) ? body.getStatements().at(-1) : undefined;
  const returns = body?.getDescendantsOfKind(SyntaxKind.ReturnStatement).filter(entry => entry.getFirstAncestor(functionScope) === fn);
  if (!Node.isReturnStatement(last) || returns?.length !== 1) return;
  const instance = shallow(last.getExpression());
  const access = Node.isCallExpression(instance) && !instance.getArguments().length ? member(instance.getExpression()) : undefined;
  const getter = access?.getName() === 'getInstance' ? shallow(access.getExpression()) : undefined;
  const adapter = Node.isCallExpression(getter) && !getter.getArguments().length ? member(getter.getExpression()) : undefined;
  if (adapter?.getName() !== 'getHttpAdapter' || value(adapter.getExpression()) !== factory) return;
  return [instance as CallExpression, getter as CallExpression];
}

// References to the outer server in `scope`: registrations (`use` and route methods) are returned with their call;
// settings and listen are inert; an argument of `allowed` (the call handing it to the application factory) or of
// http.createServer is fine; anything else may register layers out of sight.
function serverCalls(scope: Node, server: Node, name: string, skip: Set<Node>, allowed: (call: CallExpression) => boolean, model: NestModel) {
  const found: { call: CallExpression; method: string }[] = [];
  for (const reference of scope.getDescendantsOfKind(SyntaxKind.Identifier)) {
    if (reference.getText() !== name || skip.has(reference) || definition(reference) !== server) continue;
    const access = member(reference.getParentIfKind(SyntaxKind.PropertyAccessExpression));
    const call = access?.getExpression() === reference ? access.getParentIfKind(SyntaxKind.CallExpression) : undefined;
    if (call && call.getExpression() === access) {
      // Express application methods return the application (except listen and the one-argument `get` setting read), so
      // a chain `server.disable(...).use(a).use(b)` registers each chained call on the same server.
      let current = call;
      let method = access!.getName();
      let handled = true;
      while (handled) {
        if (skip.has(current) || inertMethods.has(method)) {
          // settings and listen add no layer
        } else if (method === 'use' || routeMethods.has(method)) found.push({ call: current, method });
        else {
          handled = current !== call;
          if (handled) model.issue('outer server reference unresolved', current);
          break;
        }
        if (method === 'listen' || method === 'get' && current.getArguments().length === 1) break;
        const next = member(current.getParentIfKind(SyntaxKind.PropertyAccessExpression));
        const nextCall = next?.getParentIfKind(SyntaxKind.CallExpression);
        if (!next || !nextCall || nextCall.getExpression() !== next) break;
        current = nextCall;
        method = next.getName();
      }
      if (handled) continue;
    }
    const parent = reference.getParent();
    if (Node.isCallExpression(parent) && parent.getArguments().includes(reference) &&
        (allowed(parent) || ['http', 'https'].some(pkg => imported(parent.getExpression(), pkg) === 'createServer'))) continue;
    model.issue('outer server reference unresolved', reference);
  }
  return found;
}

export type OuterServer = { mounts: OuterMount[]; attached: boolean; skip: Set<Node> };

// The outer Express server a Nest application created in a function is attached to: the selected entry `use`s the
// awaited result of that function, which returns `app.getHttpAdapter().getInstance()`. Express runs the outer stack in
// registration order and mounts the Nest instance when that `use` runs, so the layers before it are the entry's
// `server.use` calls that run first (module-level code runs before a listen callback or an awaited result), then the
// factory's own `use` calls on the parameter bound to the server, made before it returns. Undefined when the function
// does not return the instance.
export function attachedServer(root: string, files: SourceFile[], calls: CallExpression[], factory: CallExpression,
                               model: NestModel): OuterServer | undefined {
  const fn = factory.getFirstAncestor(functionScope) as Callable | undefined;
  const chain = fn && returnedInstance(fn, factory);
  if (!fn || !chain) return;
  const skip = new Set<Node>(chain);
  const fnName = Node.isMethodDeclaration(fn) || Node.isFunctionDeclaration(fn) ? fn.getName() :
    fn.getParentIfKind(SyntaxKind.VariableDeclaration)?.getName();
  if (!fnName) return;
  const target = (call: Node | undefined) => Node.isCallExpression(call) && call.getExpression().getText().endsWith(fnName) &&
    callable(call.getExpression()) === fn;
  // `server.use(await init(...))`, or a const holding the awaited result.
  const attaches = calls.filter(call => member(call.getExpression())?.getName() === 'use' && call.getArguments().length === 1 &&
    target(value(call.getArguments()[0])));
  if (!attaches.length) return;
  const entry = selectEntry(root, files);
  for (const input of entry.inputs) model.packageInputs.add(input);
  const unresolved = (reason: string, node: Node) => {
    model.issue(reason, node);
    return { mounts: [], attached: false, skip };
  };
  const local = attaches.filter(call => call.getSourceFile() === entry.file);
  if (!entry.file) return unresolved('outer server entry unresolved', attaches[0]);
  if (local.length !== 1) return unresolved(`outer server attach point unresolved (entry ${entry.label})`, local[1] ?? attaches[0]);
  // Another file attaches the application too, and a production hint names no source file: the entry may be that file.
  if (entry.unsure && attaches.some(call => call.getSourceFile() !== entry.file)) {
    model.issue(`outer server entry unresolved: ${entry.unsure} names no source file`, local[0]);
  }
  const attach = local[0];
  const argument = shallow(attach.getArguments()[0])!;
  const holder = Node.isIdentifier(argument) ? definition(argument) : undefined;
  const produced = Node.isVariableDeclaration(holder) ? shallow(holder.getInitializer()) : argument;
  const invocation = value(argument) as CallExpression;
  const awaited = Node.isAwaitExpression(produced);
  if (fn.isAsync() && !awaited) return unresolved('outer server attach point unresolved: application promise not awaited', attach);
  const server = expressServer(member(attach.getExpression())!.getExpression());
  if (!server || server.getSourceFile() !== entry.file || !Node.isSourceFile(server.getVariableStatement()?.getParent())) {
    return unresolved('outer server unresolved', attach);
  }
  const reach = moduleReach(attach, server, calls);
  if (!reach) return unresolved('outer server attach point unresolved: not run once', attach);
  const scope = attach.getFirstAncestor(functionScope);
  // An awaited result inside a function mounts after the module body finishes, as a listen callback does (a
  // top-level await suspends the module body itself).
  const deferred = reach.deferred || awaited && !!scope;
  const name = server.getName();
  const registrations: Registration[] = [];
  const later: Registration[] = [];
  const found = serverCalls(entry.file, server, name, new Set([server.getNameNode(), attach]),
    call => call === invocation, model);
  for (const { call, method } of found) {
    const where = call.getFirstAncestor(functionScope);
    const registration = { call, method, via: `${name}.${method}`, boundary: where ?? entry.file };
    if (where && where === scope) {
      if (call.getEnd() <= attach.getStart()) later.push(registration);
      continue;
    }
    if (!where) {
      const statement = call.getParentWhile(parent => !Node.isSourceFile(parent))!;
      if (statement.getEnd() <= reach.statement.getStart() || deferred && statement.getStart() >= reach.statement.getEnd()) {
        registrations.push(registration);
      }
      continue;
    }
    model.issue(`outer server registration order unresolved: ${method}`, call);
  }
  // Calls in the attaching function before the attach run after the module body when that function is deferred.
  if (later.length && registrations.some(item => item.call.getStart() > reach.statement.getEnd()) && !reach.deferred) {
    model.issue('outer server registration order unresolved', later[0].call);
  }
  registrations.sort((a, b) => a.call.getStart() - b.call.getStart());
  registrations.push(...later);
  // With the awaited result held in a const (`const handler = await init(server); ...; server.use(handler)`), the
  // factory's own calls run where it is invoked: registrations between that call and the attach come after them.
  const after: Registration[] = [];
  if (Node.isVariableDeclaration(holder)) {
    const invocationScope = invocation.getFirstAncestor(functionScope);
    const between = (item: Registration) => item.call.getStart() >= invocation.getEnd() && item.call.getEnd() <= attach.getStart();
    if (invocationScope !== scope || invocation.getStart() > attach.getStart()) {
      const moved = registrations.find(between);
      if (moved) model.issue('outer server registration order unresolved', moved.call);
    } else {
      for (const item of registrations.filter(item => item.call.getFirstAncestor(functionScope) === scope && between(item))) {
        registrations.splice(registrations.indexOf(item), 1);
        after.push(item);
      }
    }
  }
  // The factory's parameter bound to the server argument.
  const position = invocation.getArguments().findIndex(arg => definition(shallow(arg)) === server);
  const parameter = position >= 0 ? fn.getParameters()[position] : undefined;
  if (parameter && !parameter.isRestParameter() && Node.isIdentifier(parameter.getNameNode())) {
    const owner = Node.isMethodDeclaration(fn) ? `${fn.getParentIfKind(SyntaxKind.ClassDeclaration)?.getName() ?? ''}.${fnName}` : fnName;
    const paramName = parameter.getName();
    for (const { call, method } of serverCalls(fn.getBody()!, parameter, paramName, new Set(), () => false, model)) {
      if (call.getFirstAncestor(functionScope) !== fn) {
        model.issue(`outer server registration order unresolved: ${method}`, call);
        continue;
      }
      registrations.push({ call, method, via: `${paramName}.${method} inside ${owner}`, boundary: fn.getBody()! });
    }
  } else if (position >= 0) model.issue('outer server parameter unresolved', invocation.getArguments()[position]);
  registrations.push(...after);
  if (entry.label) model.notes.add(`# entry: ${entry.label}`);
  return { mounts: mounts(registrations, model), attached: true, skip };
}

// `new ExpressAdapter(server)` passed to NestFactory.create, `server` a local `const server = express()` in the file
// creating the application. Express keeps the server's `use` calls made before NestFactory.create ahead of every Nest
// layer; calls after create run once Nest has registered its own (or are interleaved with them) and stay partial
// unless they follow an awaited init/listen. Undefined when the argument is not such a server.
export function adapterServer(instance: Node | undefined, factory: CallExpression, calls: CallExpression[], model: NestModel) {
  const server = expressServer(instance);
  if (!server || server.getSourceFile() !== factory.getSourceFile()) return;
  const body = factory.getFirstAncestor(functionScope);
  const serverScope = server.getFirstAncestor(functionScope);
  if (serverScope && serverScope !== body) return;
  const file = factory.getSourceFile();
  const name = server.getName();
  const anchor = body ? moduleReach(factory, server, calls)?.statement : factory.getParentWhile(parent => !Node.isSourceFile(parent));
  const initialized = calls.find(call => call.getSourceFile() === file && call.getStart() > factory.getStart() &&
    ['init', 'listen'].includes(member(call.getExpression())?.getName() ?? '') && Node.isAwaitExpression(call.getParent()) &&
    call.getFirstAncestor(functionScope) === body && value(member(call.getExpression())!.getExpression()) === factory);
  const registrations: Registration[] = [];
  for (const { call, method } of serverCalls(file, server, name, new Set([server.getNameNode(), instance!]), () => false, model)) {
    const where = call.getFirstAncestor(functionScope);
    const before = where === body ? call.getEnd() <= factory.getStart() :
      !where && !!anchor && call.getParentWhile(parent => !Node.isSourceFile(parent))!.getEnd() <= anchor.getStart();
    if (before) registrations.push({ call, method, via: `${name}.${method}`, boundary: where ?? file });
    else if (!(where === body && initialized && call.getStart() >= initialized.getEnd())) {
      model.issue(`outer server registration order unresolved: ${method}`, call);
    }
  }
  registrations.sort((a, b) => Number(a.boundary !== file) - Number(b.boundary !== file) || a.call.getStart() - b.call.getStart());
  return mounts(registrations, model);
}
