import { Node, SyntaxKind, ts, type CallExpression, type PropertyAccessExpression, type SourceFile } from 'ts-morph';
import type { BackendEndpoint, BackendIssue } from '../BackendTypes';
import { joinPath, matchPath } from '../PathMatch';
import { NestModel } from './NestModel';
import { bindArguments, definition, envValue, functionScope, literal, member, opaqueObject, prop, substitute, unmutated, value, type FunctionNode } from './NestSyntax';

type Assumption = { name: string; node: Node; fallback?: string; config?: string };
type Issue = { reason: string; site: Node };
type Reg = { call: CallExpression; path?: string; target?: CallExpression; ids?: number[]; order: number; cond?: boolean; issues?: Issue[]; absent?: Issue };
type RouteRec = { app: CallExpression; route: Reg; ep: BackendEndpoint; issues: Issue[]; mwIssues: BackendIssue[] };

const scope = (n: Node) => n.getAncestors().find(functionScope) ?? n.getSourceFile();
const verbs = /^(get|post|put|delete|patch|options|head|all|search)$/;
const simplePath = (p: string | undefined) => p !== undefined && !/[+*?()[\]{}]/.test(p) ? p : undefined;
const declOf = (n: Node | undefined) => definition(n) ?? (s => s && !Node.isImportSpecifier(s) && !Node.isImportClause(s) && !Node.isNamespaceImport(s) ? s : undefined)(n?.getSymbol()?.getDeclarations()[0]);
const isFn = (n: Node | undefined): n is import('ts-morph').ArrowFunction | import('ts-morph').FunctionExpression => Node.isArrowFunction(n) || Node.isFunctionExpression(n);
const terminates = (n: Node | undefined): boolean => !!n && (Node.isReturnStatement(n) || Node.isThrowStatement(n) ||
  Node.isExpressionStatement(n) && n.getExpression().getText().startsWith('process.exit(') ||
  Node.isBlock(n) && n.getStatements().some(terminates) || Node.isIfStatement(n) && terminates(n.getThenStatement()) && terminates(n.getElseStatement()));
const assumeText = (a: Assumption, prefix: string) => a.config ? `${prefix} assumes ${a.config}=${JSON.stringify(a.fallback)} (config may override)`
  : `${prefix} assumes process.env.${a.name} unset${a.fallback !== undefined ? ` (default ${JSON.stringify(a.fallback)})` : ''}`;

function pkgInfo(node: Node | undefined, seen = new Set<Node>()): { spec: string; member?: string; esm?: boolean } | undefined {
  if (!node || seen.has(node)) return;
  seen.add(node);
  const r = value(node);
  if (Node.isCallExpression(r) && r.getExpression().getText() === 'require') { const s = literal(r.getArguments()[0]); return s ? { spec: s } : undefined; }
  const raw = r?.getSymbol()?.getDeclarations()[0], imp = raw?.getFirstAncestorByKind(SyntaxKind.ImportDeclaration);
  if (imp && (Node.isImportClause(raw) || Node.isNamespaceImport(raw))) return { spec: imp.getModuleSpecifierValue(), esm: true };
  if (imp && Node.isImportSpecifier(raw)) return { spec: imp.getModuleSpecifierValue(), member: raw.getName(), esm: true };
  const decl = Node.isIdentifier(r) ? declOf(r) : undefined;
  if (Node.isVariableDeclaration(decl) && decl.getVariableStatement()?.getDeclarationKind() === 'const') return pkgInfo(decl.getInitializer(), seen);
  if (Node.isImportEqualsDeclaration(decl) && Node.isExternalModuleReference(decl.getModuleReference())) {
    const s = literal((decl.getModuleReference() as import('ts-morph').ExternalModuleReference).getExpression());
    return s ? { spec: s } : undefined;
  }
  if (Node.isBindingElement(raw ?? decl) && Node.isObjectBindingPattern((raw ?? decl)!.getParent()) && Node.isVariableDeclaration((raw ?? decl)!.getParent()!.getParent())) {
    const b = raw ?? decl!, p = pkgInfo((b.getParent()!.getParent() as import('ts-morph').VariableDeclaration).getInitializer(), seen);
    if (p && !p.member) return { spec: p.spec, member: (b as import('ts-morph').BindingElement).getPropertyNameNode()?.getText() ?? (b as import('ts-morph').BindingElement).getNameNode().getText(), esm: p.esm };
  }
}
export const requiredPackage = (node: Node | undefined) => (i => i && !i.esm && !i.member && !i.spec.startsWith('.') ? i.spec : undefined)(pkgInfo(node));

function prefixOverlaps(prefix: string, path: string) {
  const split = (p: string) => joinPath(p).slice(1).split('/').filter(Boolean);
  const a = split(prefix), b = split(path), param = (s: string) => /^(?::[\w]+|\{[\w]+\}|\[[\w]+\])$/.test(s) || s === '<?>' || /^\*/.test(s);
  const open = b.some(s => s === '<?>' || /^\*/.test(s));
  return (open || b.length >= a.length) && a.every((seg, i) => i < b.length ? param(seg) || param(b[i]) || seg.toLowerCase() === b[i].toLowerCase() : open);
}

export function expressMounts(calls: CallExpression[], files: SourceFile[], model: NestModel, factory?: CallExpression, instance?: Node) {
  if (!instance && !files.some(f => f.getText().includes('express') || f.getText().includes('getHttpAdapter'))) {
    return { factoryReached: false, nest: (endpoints: BackendEndpoint[]) => endpoints, endpoints: [] };
  }
  const registrations = new Map<CallExpression, Reg[]>(), routes: RouteRec[] = [];
  const visited = new Set<CallExpression>(), seenReg = new Set<string>(), active = new Set<Node>(), listened = new Set<CallExpression>();
  const assigned = new Map<Node, Node | null>(), absentVars = new Map<Node, Issue>(), dirty = new Map<Node, boolean>(), cjsCache = new Map<SourceFile, { def?: Node; members: Map<string, Node> }>(), pending: (() => void)[] = [];
  let beforeFactory = 0, server: CallExpression | undefined, factoryReached = false, order = 0, listenedNest = false, bindings = new Map<Node, Node[] | undefined>();

  const isReassigned = (decl: Node) => {
    if (!dirty.has(decl)) {
      const name = Node.isVariableDeclaration(decl) ? decl.getNameNode() : undefined;
      dirty.set(decl, !Node.isIdentifier(name) || name.findReferencesAsNodes().some(ref => ref !== name && (() => {
        const p = ref.getParent();
        return Node.isPostfixUnaryExpression(p) || Node.isPrefixUnaryExpression(p) && [SyntaxKind.PlusPlusToken, SyntaxKind.MinusMinusToken].includes(p.getOperatorToken()) ||
          Node.isBinaryExpression(p) && p.getLeft() === ref && p.getOperatorToken().getKind() === SyntaxKind.EqualsToken;
      })()));
    }
    return dirty.get(decl)!;
  };
  const cjsExport = (spec: string, from: SourceFile, key?: string) => {
    const res = ts.resolveModuleName(spec, from.getFilePath(), from.getProject().getCompilerOptions(), ts.sys).resolvedModule;
    const file = res ? from.getProject().getSourceFile(res.resolvedFileName) : from.getReferencedSourceFiles().find(f =>
      f.getFilePath().replace(/\.[cm]?[jt]sx?$/, '').endsWith(spec.replace(/^\.\//, '').replace(/\.[cm]?[jt]sx?$/, '')));
    if (!file) return;
    if (!cjsCache.has(file)) {
      const entry = { members: new Map<string, Node>() } as { def?: Node; members: Map<string, Node> };
      for (const s of file.getStatements()) {
        const ex = Node.isExpressionStatement(s) ? s.getExpression() : undefined;
        if (Node.isBinaryExpression(ex) && ex.getOperatorToken().getKind() === SyntaxKind.EqualsToken) {
          const lhs = ex.getLeft().getText();
          if (lhs === 'module.exports') entry.def = ex.getRight();
          else if (lhs.startsWith('exports.') || lhs.startsWith('module.exports.')) entry.members.set(lhs.split('.').at(-1)!, ex.getRight());
        }
      }
      cjsCache.set(file, entry);
    }
    const cached = cjsCache.get(file)!;
    return key ? cached.members.get(key) : cached.def;
  };
  const readMember = (base: Node | undefined, key: string, from: SourceFile) => {
    const i = pkgInfo(base), exp = i && !i.esm && i.spec.startsWith('.') ? cjsExport(i.spec, from, key) : undefined;
    return exp ?? prop(resolveObj(base), key);
  };
  const unwrap = (node: Node | undefined, seen = new Set<Node>(), keepProp = false): Node | undefined => {
    while (node && !seen.has(node)) {
      seen.add(node);
      if (!(node = value(node))) return;
      const req = Node.isCallExpression(node) ? pkgInfo(node) : undefined, cjs = req && !req.esm && req.spec.startsWith('.') ? cjsExport(req.spec, node.getSourceFile()) : undefined;
      if (cjs) { node = cjs; continue; }
      if (Node.isIdentifier(node) || Node.isPropertyAccessExpression(node)) {
        const decl = declOf(node), raw = node.getSymbol()?.getDeclarations()[0], eq = Node.isPropertyAccessExpression(decl) ? decl.getParent() : undefined;
        if (decl && bindings.has(decl)) { node = bindings.get(decl)?.[0]; continue; }
        if (decl && assigned.has(decl)) { if (!assigned.get(decl)) return; node = assigned.get(decl)!; continue; }
        if (Node.isExportAssignment(decl)) { node = decl.getExpression(); continue; }
        if (Node.isBinaryExpression(eq) && eq.getLeft() === decl && eq.getOperatorToken().getKind() === SyntaxKind.EqualsToken) { node = eq.getRight(); continue; }
        if (Node.isVariableDeclaration(decl) && decl.getInitializer() && !isReassigned(decl)) { node = decl.getInitializer()!; continue; }
        const b = Node.isBindingElement(decl) ? decl : Node.isBindingElement(raw) ? raw : undefined;
        if (b && Node.isObjectBindingPattern(b.getParent()) && Node.isVariableDeclaration(b.getParent()!.getParent())) {
          const hit = readMember((b.getParent()!.getParent() as import('ts-morph').VariableDeclaration).getInitializer(), b.getPropertyNameNode()?.getText() ?? b.getNameNode().getText(), b.getSourceFile());
          if (hit) { node = hit; continue; }
        }
        if (Node.isPropertyAccessExpression(node) && !keepProp) { const hit = readMember(node.getExpression(), node.getName(), node.getSourceFile()); if (hit) { node = hit; continue; } }
      }
      return node;
    }
  };
  const resolveObj = (node: Node | undefined, depth = 0): import('ts-morph').ObjectLiteralExpression | undefined => {
    const r = depth < 8 ? unwrap(node) : undefined;
    if (Node.isObjectLiteralExpression(r)) return r;
    const fn = Node.isCallExpression(r) ? functionValue(r.getExpression()) : undefined, rets = fn && returnExprs(fn);
    if (rets?.length === 1) return resolveObj(rets[0], depth + 1);
  };
  const functionValue = (node: Node | undefined): FunctionNode | import('ts-morph').MethodDeclaration | undefined => {
    const r = unwrap(node), decl = isFn(r) ? undefined : declOf(r);
    if (isFn(r)) return r;
    if (!decl || decl.getSourceFile().isDeclarationFile() || /[\\/]node_modules[\\/]/.test(decl.getSourceFile().getFilePath())) return;
    if (Node.isFunctionDeclaration(decl) && decl.getBody() || Node.isMethodDeclaration(decl) && decl.getBody() && !decl.getDescendantsOfKind(SyntaxKind.ThisKeyword).length) return decl;
    if (Node.isExportAssignment(decl)) return functionValue(decl.getExpression());
    if (Node.isVariableDeclaration(decl) && !isReassigned(decl)) { const init = unwrap(decl.getInitializer()); if (isFn(init)) return init; }
  };
  const evalEnv = (node: Node | undefined, assumed: Assumption[]) => envValue(node, (name, site) => assumed.push({ name, node: site }), n => unwrap(n, new Set(), true), (r, recurse) => {
    const key = Node.isPropertyAccessExpression(r) ? r.getName() : Node.isElementAccessExpression(r) ? literal(r.getArgumentExpression()) : undefined;
    const base = key ? (r as PropertyAccessExpression).getExpression() : undefined, obj = base ? resolveObj(base) : undefined;
    const field = key && obj && !opaqueObject(obj) && unmutated(base!, ref => {
      const p = ref.getParent(); return (Node.isPropertyAccessExpression(p) || Node.isElementAccessExpression(p)) && p.getExpression() === ref;
    }) ? prop(obj, key) : undefined;
    if (!field) return;
    const before = assumed.length, v = recurse(field);
    if (v && assumed.length === before && (typeof v.value === 'boolean' || typeof v.value === 'string')) assumed.push({ name: key!, node: r, fallback: String(v.value), config: `${base!.getText()}.${key}` });
    return v;
  });
  const staticText = (node: Node | undefined, assumed?: Assumption[], seen = new Set<Node>()): string | undefined => {
    const r = unwrap(node, new Set(), !!assumed);
    if (!r || seen.has(r)) return;
    seen.add(r);
    const lit = literal(r);
    if (lit !== undefined) return lit;
    if (Node.isTemplateExpression(r)) {
      let out = r.getHead().getLiteralText();
      for (const s of r.getTemplateSpans()) { const part = staticText(s.getExpression(), assumed, seen); if (part === undefined) return; out += part + s.getLiteral().getLiteralText(); }
      return out;
    }
    if (Node.isBinaryExpression(r) && r.getOperatorToken().getKind() === SyntaxKind.PlusToken) {
      const a = staticText(r.getLeft(), assumed, seen), b = staticText(r.getRight(), assumed, seen);
      return a !== undefined && b !== undefined ? a + b : undefined;
    }
    if (!assumed) return;
    const local: Assumption[] = [], ev = evalEnv(r, local);
    if (ev && typeof ev.value === 'string') { if (local.at(-1)) local.at(-1)!.fallback = ev.value; assumed.push(...local); return ev.value; }
  };
  const branchOf = (node: Node, boundary: Node) => {
    let cond = false, absent: Issue | undefined;
    const assumed: Assumption[] = [];
    const check = (test: Node, want: boolean | 'null') => {
      const list: Assumption[] = [], ev = evalEnv(test, list);
      if (!ev) { cond = true; return; }
      assumed.push(...list);
      if (!(want === 'null' ? ev.value == null : Boolean(ev.value) === want)) absent ??= list.length ? { site: list[0].node, reason: assumeText(list[0], 'Express registration') } : { site: test, reason: 'unreachable Express registration' };
    };
    for (let c = node, p = node.getParent(); p && p !== boundary; c = p, p = p.getParent()) {
      if (functionScope(p) || ts.isIterationStatement(p.compilerNode, false) || Node.isCatchClause(p) || Node.isSwitchStatement(p)) cond = true;
      else if (Node.isTryStatement(p) && c === p.getTryBlock() && p.getCatchClause() && !terminates(p.getCatchClause()!.getBlock()) &&
          ((Node.isBlock(p.getParent()) || Node.isSourceFile(p.getParent())) && (p.getParent() as import('ts-morph').Block).getStatements().at(-1) !== p)) cond = true;
      else if (Node.isIfStatement(p) && c !== p.getExpression()) check(p.getExpression(), c === p.getThenStatement());
      else if (Node.isConditionalExpression(p) && c !== p.getCondition()) check(p.getCondition(), c === p.getWhenTrue());
      else if (Node.isBinaryExpression(p) && c === p.getRight()) {
        const op = p.getOperatorToken().getKind();
        if (op === SyntaxKind.AmpersandAmpersandToken) check(p.getLeft(), true);
        else if (op === SyntaxKind.BarBarToken) check(p.getLeft(), false);
        else if (op === SyntaxKind.QuestionQuestionToken) check(p.getLeft(), 'null');
      }
      if (Node.isBlock(p) || Node.isSourceFile(p)) for (const stmt of (p as import('ts-morph').Block).getStatements()) {
        if (stmt.getEnd() > c.getStart()) break;
        if (terminates(stmt)) absent ??= { site: stmt, reason: 'unreachable Express registration' };
        else if (Node.isIfStatement(stmt) && !stmt.getElseStatement() && terminates(stmt.getThenStatement())) check(stmt.getExpression(), false);
      }
    }
    return { cond, assumed, absent };
  };
  const returnExprs = (fn: FunctionNode | import('ts-morph').MethodDeclaration) => {
    const body = fn.getBody();
    return !body ? [] : !Node.isBlock(body) ? [body] : body.getDescendantsOfKind(SyntaxKind.ReturnStatement)
      .filter(e => scope(e) === fn && !branchOf(e, fn).absent).map(e => e.getExpression());
  };
  const resolve = (node: Node | undefined, depth = 0): CallExpression | undefined => {
    const call = depth < 12 ? unwrap(node) : undefined;
    if (!Node.isCallExpression(call)) return;
    const callee = unwrap(call.getExpression()) ?? call.getExpression(), access = member(callee), accName = access?.getName();
    const base = pkgInfo(callee), parent = access && pkgInfo(access.getExpression());
    if (base?.spec === 'express' && (!base.member || ['Router', 'default'].includes(base.member)) || parent?.spec === 'express' && !parent.member && ['Router', 'default'].includes(accName!)) return call;
    if (call === factory) return server ?? (instance ? resolve(instance, depth + 1) : factory);
    if (accName === 'getInstance') {
      const adapter = unwrap(access!.getExpression()), getter = Node.isCallExpression(adapter) ? member(adapter.getExpression()) : undefined;
      if (getter?.getName() === 'getHttpAdapter') return resolve(getter.getExpression(), depth + 1);
    }
    if (accName && (accName === 'use' || verbs.test(accName) && call.getArguments().length > 1 || ['enable', 'disable'].includes(accName) || accName === 'set' && call.getArguments().length === 2)) return resolve(access!.getExpression(), depth + 1);
    if (callee.getText() === 'Promise.resolve') return resolve(call.getArguments()[0], depth + 1);
    const runFn = (fn: FunctionNode | import('ts-morph').MethodDeclaration | undefined, argList: readonly Node[]) => {
      const rets = fn && scope(call) !== fn ? returnExprs(fn) : [], args = rets.length ? bindArguments(fn as FunctionNode, argList) : undefined;
      if (!args) return;
      for (const [k, v] of args) bindings.set(k, v);
      let target: CallExpression | undefined;
      for (const expr of rets) { const t = resolve(expr, depth + 1); if (!t || target && target !== t) { target = undefined; break; } target = t; }
      for (const k of args.keys()) bindings.delete(k);
      return target;
    };
    return accName === 'then' ? runFn(functionValue(call.getArguments()[0]), [access!.getExpression()]) : runFn(functionValue(callee), substitute(call.getArguments(), bindings) ?? []);
  };
  const bindMw = (node: Node, call: CallExpression, kind: 'middleware' | 'route-middleware', lScope: 'app' | 'route', via: string, cond: boolean, extra?: { ids: number[] }) => {
    const arg = unwrap(node), callee = Node.isCallExpression(arg) ? unwrap(arg.getExpression()) ?? arg.getExpression() : undefined, acc = callee && member(callee);
    const req = callee && (pkgInfo(callee) ?? (acc ? pkgInfo(acc.getExpression()) : undefined));
    if (Node.isCallExpression(arg) && req && !req.esm && !req.spec.startsWith('.') && /^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(req.spec)) {
      return [model.add({ ...model.site(call), kind, scope: lScope, name: arg.getExpression().getText(),
        call: '(' + arg.getArguments().map(n => n.getText()).join(', ') + ')', via: [via, 'library ' + req.spec], flags: cond ? ['cond'] : undefined })];
    }
    const decl = declOf(node);
    const bindArg = arg && (Node.isExportAssignment(definition(node)) || pkgInfo(node) || Node.isPropertyAccessExpression(node) && pkgInfo(node.getExpression()) || decl && assigned.has(decl)) ? arg : node;
    return model.bind([bindArg], kind, lScope, call, [via], { conditional: cond, ...extra });
  };
  const byScope = new Map<Node, Node[]>(), addScoped = (n: Node) => (byScope.get(scope(n)) ?? byScope.set(scope(n), []).get(scope(n))!).push(n);
  calls.forEach(addScoped);
  files.forEach(f => {
    if (!f.getText().includes('=')) return;
    f.getDescendantsOfKind(SyntaxKind.VariableDeclaration).forEach(d => d.getInitializer() && d.getVariableStatement()?.getDeclarationKind() !== 'const' && addScoped(d));
    f.getDescendantsOfKind(SyntaxKind.BinaryExpression).forEach(b => b.getOperatorToken().getKind() === SyntaxKind.EqualsToken && addScoped(b));
  });

  const walk = (owner: Node, uncertain = false, assumptions: Assumption[] = [], absent?: Issue, split = false, resume = 0) => {
    if (active.has(owner) || active.size >= 12) return;
    active.add(owner);
    const list = (byScope.get(owner) ?? []).sort((a, b) => a.getEnd() - b.getEnd()), pause = split ? owner.getDescendantsOfKind(SyntaxKind.AwaitExpression).find(n => scope(n) === owner)?.getEnd() : undefined;
    for (const [i, item] of list.entries()) {
      if (i < resume) continue;
      if (pause !== undefined && item.getEnd() > pause) { const capB = new Map(bindings), capA = [...assumptions]; pending.push(() => { bindings = capB; walk(owner, uncertain, capA, absent, false, i); }); break; }
      const br = branchOf(item, owner), itemUncertain = uncertain || br.cond, itemAssumed = [...assumptions, ...br.assumed], itemAbsent = absent ?? br.absent;
      if (!Node.isCallExpression(item)) {
        const decl = Node.isVariableDeclaration(item) ? item : Node.isBinaryExpression(item) && Node.isIdentifier(item.getLeft()) ? declOf(item.getLeft()) : undefined;
        const rhs = Node.isVariableDeclaration(item) ? item.getInitializer()! : (item as import('ts-morph').BinaryExpression).getRight();
        if (Node.isVariableDeclaration(decl)) {
          if (itemAbsent) absentVars.set(decl, itemAbsent);
          else { if (!itemUncertain && !itemAssumed.length) absentVars.delete(decl); assigned.set(decl, itemUncertain || assigned.has(decl) && assigned.get(decl) !== rhs ? null : rhs); }
        }
        continue;
      }
      const call = item, repeated = visited.has(call);
      visited.add(call);
      const access = member(unwrap(call.getExpression()) ?? call.getExpression()), name = access?.getName(), args = substitute(call.getArguments(), bindings) ?? call.getArguments();
      if (call === factory) { beforeFactory = ++order; factoryReached = !itemUncertain && !repeated && !itemAbsent; server = instance ? resolve(instance) : factory; }
      const receiver = access && (name === 'use' || name === 'listen' || verbs.test(name!) && args.length > 1) ? resolve(access.getExpression()) : undefined;
      if (receiver && name === 'listen') { if (unwrap(access!.getExpression()) === factory) listenedNest = true; else if (!itemAbsent) listened.add(receiver); continue; }
      if (receiver && unwrap(access!.getExpression()) !== factory) {
        if (seenReg.has(`${receiver.getStart()}:${call.getStart()}`)) { model.issue('repeated Express registration execution unresolved', call); continue; }
        seenReg.add(`${receiver.getStart()}:${call.getStart()}`);
        if (!registrations.has(receiver)) registrations.set(receiver, []);
        const varIssues = args.flatMap(a => { const d = declOf(a); return d && absentVars.has(d) ? [absentVars.get(d)!] : []; });
        const baseIssues: Issue[] = [...itemUncertain ? [{ reason: 'conditional Express registration', site: call }] : [], ...itemAssumed.map(a => ({ reason: assumeText(a, 'Express registration'), site: a.node })), ...varIssues];
        if (name === 'use') {
          const pathAssumed: Assumption[] = [], pathStr = staticText(args[0], pathAssumed), targets = args.map(a => resolve(a)), arg0 = unwrap(args[0]);
          const arg0Pkg = Node.isCallExpression(arg0) ? (c => pkgInfo(c) ?? (member(c) ? pkgInfo(member(c)!.getExpression()) : undefined))(unwrap(arg0.getExpression()) ?? arg0.getExpression()) : undefined;
          const hasPath = pathStr !== undefined || args.length > 1 && (targets.slice(1).some(Boolean) || Node.isRegularExpressionLiteral(arg0) || Node.isArrayLiteralExpression(arg0) ||
            !!arg0 && (arg0.getText().startsWith('process.env') || !(arg0Pkg && !arg0Pkg.spec.startsWith('.')) && !functionValue(arg0)));
          const path = hasPath ? simplePath(pathStr) : '', items = args.slice(hasPath ? 1 : 0).flatMap(a => { const u = unwrap(a); return Node.isArrayLiteralExpression(u) ? u.getElements() : [a]; });
          for (const mwArg of items) {
            const target = items === args ? targets[args.indexOf(mwArg)] : resolve(mwArg);
            const ids = itemAbsent || target ? undefined : bindMw(mwArg, call, 'middleware', 'app', 'app.use', itemUncertain);
            if (!itemAbsent && (path === undefined || !target && !ids?.length)) model.issue('Express mount path or value unresolved', call);
            registrations.get(receiver)!.push({ call, path, target, ids, order: ++order, cond: itemUncertain, absent: itemAbsent,
              issues: [...baseIssues, ...pathAssumed.map(a => ({ reason: assumeText(a, 'Express mount path'), site: a.node }))] });
          }
        } else if (args.length > 1) {
          const handler = args.at(-1), fn = functionValue(handler), rAssumed: Assumption[] = [], mwIssues: BackendIssue[] = [], routePath = simplePath(staticText(args[0], rAssumed)) ?? '/<?>';
          const issues: Issue[] = [...baseIssues, ...rAssumed.map(a => ({ reason: assumeText(a, 'Express route path'), site: a.node })), ...routePath.includes('<?>') ? [{ reason: 'Express route path unresolved', site: call }] : []];
          const response = fn?.getParameters()[1], body = fn?.getBody(), last = Node.isBlock(body) ? body.getStatements().at(-1) : body;
          const expr = Node.isReturnStatement(last) || Node.isExpressionStatement(last) ? last.getExpression() : last, send = Node.isCallExpression(expr) ? member(expr.getExpression()) : undefined;
          let res = send?.getExpression();
          for (let k = 0; k < 4 && res && Node.isCallExpression(value(res)); k++) { const inner = member((value(res) as CallExpression).getExpression()); if (!inner || !/^(status|set|header|type)$/.test(inner.getName())) break; res = inner.getExpression(); }
          const next = fn?.getParameters()[2]?.getNameNode();
          if (Node.isIdentifier(next) && next.findReferencesAsNodes().some(r => r !== next) || !send || !response || declOf(res) !== response || !/^(send|json|jsonp|end|redirect|sendStatus|sendFile|render)$/.test(send.getName())) {
            issues.push({ reason: 'Express route fall-through unresolved', site: call });
          }
          const ids = itemAbsent ? [] : args.slice(1, -1).flatMap(mw => { const prev = model.issues.length, bound = bindMw(mw, call, 'route-middleware', 'route', 'route', itemUncertain, { ids: [] }); mwIssues.push(...model.issues.splice(prev)); return bound; });
          const route: Reg = { call, ids, order: ++order, cond: itemUncertain, absent: itemAbsent };
          if (!itemAbsent) registrations.get(receiver)!.push(route);
          routes.push({ app: receiver, route, issues, mwIssues, ep: { id: -1, method: name === 'all' ? '*' : name!.toUpperCase(), path: joinPath(routePath), rawPath: joinPath(routePath),
            site: model.site(call), handler: { ...model.site(fn ?? handler ?? call), name: fn && Node.isFunctionDeclaration(fn) ? fn.getName() ?? '<handler>' : handler?.getText().split('\n')[0] ?? '<handler>' },
            chain: [], flags: itemUncertain && !itemAbsent ? ['cond'] : undefined } });
        }
        continue;
      }
      const fn = functionValue(call.getExpression()), params = fn && bindArguments(fn as FunctionNode, args);
      if (fn && params && !active.has(fn)) {
        for (const [k, v] of params) bindings.set(k, v);
        walk(fn, itemUncertain, itemAssumed, itemAbsent, fn.isAsync() && !Node.isAwaitExpression(call.getParent()));
        for (const k of params.keys()) bindings.delete(k);
      } else if (!fn) for (const arg of args) {
        const cb = functionValue(arg), p = name === 'then' && access && cb && bindArguments(cb as FunctionNode, [access.getExpression()]);
        if (!cb) continue;
        if (p) for (const [k, v] of p) bindings.set(k, v);
        if (name === 'then') { const capB = new Map(bindings), capA = [...itemAssumed]; pending.push(() => { bindings = capB; walk(cb, itemUncertain, capA, itemAbsent); }); }
        else walk(cb, true, itemAssumed, itemAbsent);
        if (p) for (const k of p.keys()) bindings.delete(k);
      }
    }
    active.delete(owner);
  };

  const seenFiles = new Set<SourceFile>(), project = new Set(files);
  const startup = (f: SourceFile) => { if (!seenFiles.has(f)) { seenFiles.add(f); f.getReferencedSourceFiles().forEach(d => project.has(d) && startup(d)); walk(f); } };
  files.forEach(startup);
  for (let index = 0; index < pending.length && index < calls.length; index++) pending[index]();
  bindings.clear();
  for (const call of calls) {
    const access = member(unwrap(call.getExpression()) ?? call.getExpression());
    if (!visited.has(call) && access?.getName() === 'use' && resolve(access.getExpression()) && call.getArguments().some(a => resolve(a) || !functionValue(a))) model.issue('Express mount execution unresolved', call);
  }

  const layers = (app: CallExpression, stop: Reg | undefined, path: string, cutoff = Infinity) => {
    const ids: number[] = [], issues: Issue[] = [], max = stop ? stop.order : cutoff;
    for (const entry of registrations.get(app) ?? []) {
      if (entry.order >= max) break;
      const matches = !entry.path || entry.path === '/' || !path.includes('<?>') && matchPath(entry.path, path, true, true);
      if (entry.absent && !entry.target && (matches || entry.path && prefixOverlaps(entry.path, path))) issues.push(entry.absent);
      if (entry.absent || !entry.ids || entry.path === undefined) continue;
      if (matches) { ids.push(...entry.ids); if (entry.issues) issues.push(...entry.issues); }
      else if (prefixOverlaps(entry.path, path)) model.issue('Express middleware depends on request path', entry.call);
    }
    return { ids, issues };
  };
  const parents = (app: CallExpression, path: string, seen = new Set<CallExpression>()): { path: string; ids: number[]; cond: boolean; issues: Issue[]; order: number }[] => {
    if (seen.has(app)) { model.issue('cyclic Express mount', app); return [{ path, ids: [], cond: false, issues: [], order: Infinity }]; }
    const next = new Set(seen).add(app);
    const mounts = [...registrations].flatMap(([outer, entries]) => entries.filter(e => !e.absent && e.target === app).flatMap(entry => {
      const full = joinPath(entry.path ?? '<?>', path), own = layers(outer, entry, full), ownIssues = [...own.issues, ...entry.issues ?? []];
      return parents(outer, full, next).map(p => ({ path: p.path, ids: [...p.ids, ...own.ids], cond: p.cond || !!entry.cond, issues: [...p.issues, ...ownIssues], order: Math.min(p.order, entry.order) }));
    }));
    return mounts.length ? mounts : [{ path, ids: [], cond: false, issues: [], order: Infinity }];
  };
  const build = (nestEndpoints?: BackendEndpoint[]): BackendEndpoint[] => {
    const all = [...registrations.entries()], absentMounts = all.flatMap(([outer, entries]) => entries.filter(e => e.absent && e.target).map(entry => ({ outer, entry })));
    const absentTargets = new Set(absentMounts.map(m => m.entry.target!)), mountedTargets = new Set(all.flatMap(([, es]) => es.filter(e => !e.absent && e.target).map(e => e.target!)));
    const out: { ep: BackendEndpoint; order: number; issues: Issue[]; mwIssues: BackendIssue[] }[] = [];
    const emit = (app: CallExpression | undefined, ep: BackendEndpoint, orderAt: number, own: { ids: number[]; issues: Issue[] }, extraIds: number[], issues: Issue[], mwIssues: BackendIssue[]) => {
      for (const p of app ? parents(app, ep.path) : [{ path: ep.path, ids: [], cond: false, issues: [], order: Infinity }]) {
        out.push({ order: Math.min(orderAt, p.order), issues: [...p.issues, ...own.issues, ...issues], mwIssues, ep: { ...ep, path: p.path, rawPath: p.path,
          flags: ep.flags?.includes('cond') || p.cond ? ['cond'] : undefined, chain: [...p.ids, ...own.ids, ...extraIds, ...ep.chain],
          head: ep.head && { ...ep.head, chain: [...p.ids, ...own.ids, ...extraIds, ...ep.head.chain] } } });
      }
    };
    const nestActive = !(server && absentTargets.has(server) && !mountedTargets.has(server) && !listenedNest);
    if (nestActive) for (const ep of nestEndpoints ?? []) emit(server, ep, beforeFactory || Infinity, server ? layers(server, undefined, ep.path, beforeFactory) : { ids: [], issues: [] }, [], [], []);
    for (const r of routes) {
      if (r.route.absent) { if (!absentTargets.has(r.app)) for (const p of parents(r.app, r.ep.rawPath)) out.push({ order: r.route.order, issues: [], mwIssues: [], ep: { ...r.ep, path: p.path, rawPath: p.path, shadow: { ...model.site(r.route.absent.site), reason: r.route.absent.reason, absent: true } } }); continue; }
      if (absentTargets.has(r.app) && !mountedTargets.has(r.app) && !listened.has(r.app)) continue;
      emit(r.app, r.ep, r.route.order, layers(r.app, r.route, r.ep.path), r.route.ids!, r.issues, r.mwIssues);
    }
    for (const { outer, entry } of absentMounts) {
      const tRoutes = routes.filter(r => r.app === entry.target);
      const paths = entry.target === server && nestEndpoints?.length ? nestEndpoints.map(e => ({ method: e.method, path: e.rawPath })) : tRoutes.length ? tRoutes.map(r => ({ method: r.ep.method, path: r.ep.rawPath })) : [{ method: '*', path: '/*' }];
      for (const item of paths) for (const p of parents(outer, joinPath(entry.path ?? '<?>', item.path))) out.push({ order: entry.order, issues: [], mwIssues: [], ep: { id: -1, method: item.method, path: p.path, rawPath: p.path,
        site: model.site(entry.absent!.site), handler: { ...model.site(entry.absent!.site), name: 'mount' }, chain: [], shadow: { ...model.site(entry.absent!.site), reason: entry.absent!.reason, absent: true } } });
    }
    out.sort((a, b) => a.order - b.order);
    const keepIds = nestActive && !!nestEndpoints?.length && parents(server!, '/').length === 1 && !absentMounts.length, idMap = new Map<number, number[]>();
    let nextId = keepIds ? Math.max(-1, ...nestEndpoints!.map(e => e.id)) + 1 : 0;
    for (const item of out) {
      const oldId = item.ep.id, id = keepIds && oldId >= 0 ? oldId : nextId++;
      if (oldId >= 0 && id !== oldId) idMap.set(oldId, [...idMap.get(oldId) ?? [], id]);
      if (item.ep.head) { const oh = item.ep.head.id; item.ep.head.id = -1 - id; if (oh !== item.ep.head.id) idMap.set(oh, [...idMap.get(oh) ?? [], item.ep.head.id]); }
      item.ep.id = id;
      for (const iss of item.issues) model.issue(iss.reason, iss.site, [id]);
      for (const iss of item.mwIssues) model.issue(iss.reason, iss, [id]);
    }
    if (idMap.size) for (const iss of model.issues) if (iss.endpoints?.length) iss.endpoints = iss.endpoints.flatMap(id => idMap.get(id) ?? [id]);
    return out.map(item => item.ep);
  };
  server ??= factory && resolve(factory);
  if (factory && instance && (!server || !beforeFactory)) model.issue('pre-configured HTTP server unresolved', instance);
  if (server && (registrations.get(server) ?? []).some(entry => entry.order >= beforeFactory)) model.issue('Express middleware order relative to Nest initialization unresolved', factory!);
  return { factoryReached, nest: (endpoints: BackendEndpoint[]) => build(endpoints), endpoints: factory ? [] : build() };
}
