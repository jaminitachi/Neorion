import { Node, SyntaxKind, type CallExpression, type ClassDeclaration, type Decorator } from 'ts-morph';
import type { BackendIssue, BackendLayer, Site } from '../BackendTypes';
import { bindArguments, common, definition, elements, imported, localFunction, returned, substitute, value,
  type Arguments } from './NestSyntax';

export type Enhancer = 'guard' | 'interceptor' | 'pipe';
export type Binding = { conditional?: boolean; ids?: number[] };

const enhancerKinds: Record<string, Enhancer> = { UseGuards: 'guard', UseInterceptors: 'interceptor', UsePipes: 'pipe' };
const inert = new Set(['Controller', 'Version', 'HttpCode', 'Header', 'Redirect', 'SetMetadata', 'Render',
  'Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options', 'All', 'Search', 'Sse']);

export class NestModel {
  layers: BackendLayer[] = [];
  issues: BackendIssue[] = [];
  notes = new Set<string>(['# not shown: Nest default body parsers']);
  // Whether the application enables versioning (set before decorators are read).
  versioned = false;
  private layerKeys = new Map<string, number>();
  private issueKeys = new Set<string>();

  constructor(readonly site: (node: Node) => Site) {}

  issue(reason: string, node: Node | Site, ids?: number[]) {
    const issue = { ...(node instanceof Node ? this.site(node) : node), reason, endpoints: ids };
    const key = JSON.stringify(issue);
    if (!this.issueKeys.has(key)) {
      this.issueKeys.add(key);
      this.issues.push(issue);
    }
  }

  add(layer: BackendLayer) {
    const key = JSON.stringify(layer);
    const existing = this.layerKeys.get(key);
    if (existing !== undefined) return existing;
    const id = this.layers.push(layer) - 1;
    this.layerKeys.set(key, id);
    return id;
  }

  bind(nodes: Node[], kind: BackendLayer['kind'], scope: BackendLayer['scope'],
       site: Node, via: string[], context: Binding = {}, flatten = true) {
    const unresolved = (node: Node) => this.issue(`${kind} binding unresolved`, node, context.ids);
    const output: number[] = [];
    for (const node of elements(nodes, unresolved, flatten)) {
      const resolved = value(node);
      const invocation = Node.isCallExpression(resolved) || Node.isNewExpression(resolved);
      const callee = invocation ? resolved.getExpression() : resolved;
      const decl = definition(callee);
      // A binding imported from a package (not a relative or path-mapped project file) is shown
      // as a library-provided layer.
      const library = callee?.getSymbol()?.getDeclarations().map(entry => {
        if (!Node.isImportSpecifier(entry) && !Node.isImportClause(entry) && !Node.isNamespaceImport(entry)) return;
        const path = entry.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue() ?? "";
        const target = definition(Node.isPropertyAccessExpression(callee) ? callee.getExpression() : callee);
        const local = target && !target.getSourceFile().isDeclarationFile() &&
          !/[\\/]node_modules[\\/]/.test(target.getSourceFile().getFilePath());
        return path.startsWith('.') || path.startsWith('/') || local ? undefined :
          /^(?:@[\w.-]+\/)?[\w.-]+(?:\/.*)?$/.test(path) ? `library ${path}` : `import ${path}`;
      }).find(Boolean);
      const external = !!library;
      const callable = Node.isFunctionDeclaration(decl) || Node.isClassDeclaration(decl) ||
        Node.isFunctionExpression(resolved) || Node.isArrowFunction(resolved);
      if (!callee || !(callable || external || invocation && decl && !Node.isParameterDeclaration(decl))) {
        unresolved(node);
        continue;
      }
      const defSite = decl && !decl.getSourceFile().isDeclarationFile() ? this.site(decl) : undefined;
      const args = invocation ? resolved.getArguments().map(arg => arg.getText()).join(', ') : undefined;
      if (Node.isCallExpression(resolved) && decl && !decl.getSourceFile().isDeclarationFile() &&
          !external) {
        this.issue(`${kind} factory result unresolved`, resolved, context.ids);
        if (kind === 'middleware') continue;
      }
      output.push(this.add({
        ...this.site(site), kind, scope, name: callee.getText(),
        call: args !== undefined ? `(${Node.isNewExpression(resolved) ? 'new' + (args ? ' ' : '') : ''}${args})` : undefined,
        def: defSite && [defSite.file, defSite.line], via: library ? [...via, library] : via,
        flags: context.conditional ? ['cond'] : undefined
      }));
    }
    return output;
  }

  decorators(node: { getDecorators(): import('ts-morph').Decorator[] }, scope: 'controller' | 'method', ids: number[]) {
    const out: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
    // Applies one decorator expression. `call` is the decorator call (absent for a bare
    // decorator), `chain` the custom decorators it was reached through, and `params` the
    // arguments bound to the enclosing factory's parameters.
    const apply = (decorator: Decorator, callee: Node, call: CallExpression | undefined, chain: string[],
                   params: Arguments | undefined, depth: number): boolean => {
      const name = common(callee);
      if (name) {
        const kind = enhancerKinds[name];
        if (kind) {
          const args = call && substitute(call.getArguments(), params);
          if (!args) return false;
          out[kind].push(...this.bind(args, kind, scope, decorator,
            [`@${name}`, ...chain.length ? [`via ${chain.map(entry => '@' + entry).join(' > ')}`] : []], { ids }));
          return true;
        }
        if (name === 'UseFilters') {
          this.notes.add('# not shown: exception filters (error path)');
          return true;
        }
        // applyDecorators applies its decorators in argument order
        // (@nestjs/common decorators/core/apply-decorators.js:15-20).
        if (name === 'applyDecorators') {
          const children = call && substitute(call.getArguments(), params);
          if (!children) return false;
          let resolved = true;
          for (const child of children) {
            const inner = Node.isSpreadElement(child) ? undefined : value(child);
            if (Node.isCallExpression(inner)) resolved = apply(decorator, inner.getExpression(), inner, chain, params, depth + 1) && resolved;
            else resolved = false;
          }
          return resolved;
        }
        // Route paths read only a direct @Version, so a version applied through a composite
        // would leave the indexed path wrong once versioning is enabled.
        if (name === 'Version' && depth > 0 && this.versioned) {
          this.issue('route version set through a composite decorator unresolved', decorator, ids);
          return true;
        }
        return inert.has(name);
      }
      if (imported(callee, '@nestjs/swagger')) return true;
      if (depth > 8) return false;
      if (Node.isCallExpression(callee)) return false;
      const label = Node.isIdentifier(callee) || Node.isPropertyAccessExpression(callee) ? callee.getText() : '?';
      const factory = localFunction(callee);
      if (!call) {
        // A bare decorator that names a const holding a decorator expression.
        const decl = definition(callee);
        const init = Node.isVariableDeclaration(decl) && decl.getVariableStatement()?.getDeclarationKind() === 'const' ?
          value(decl.getInitializer()) : undefined;
        return Node.isCallExpression(init) && apply(decorator, init.getExpression(), init, [...chain, label], undefined, depth + 1);
      }
      const inner = returned(factory);
      const args = substitute(call.getArguments(), params);
      const bound = factory && args && bindArguments(factory, args);
      return !!bound && Node.isCallExpression(inner) &&
        apply(decorator, inner.getExpression(), inner, [...chain, label], bound, depth + 1);
    };
    // TypeScript invokes stacked decorators from bottom to top.
    for (const decorator of node.getDecorators().reverse()) {
      const call = decorator.getCallExpression();
      const callee = call?.getExpression() ?? decorator.getExpression();
      if (!apply(decorator, callee, call, [], undefined, 0)) {
        this.issue(`custom decorator ${decorator.getName()} not resolved`, decorator, ids);
      }
    }
    return out;
  }
}

export function classValue(node: Node | undefined): ClassDeclaration | undefined {
  const resolved = value(node);
  const decl = definition(resolved);
  if (Node.isClassDeclaration(decl)) return decl;
}
