import { Node, SyntaxKind, type CallExpression, type ClassDeclaration } from 'ts-morph';
import type { BackendIssue, BackendLayer, Site } from '../BackendTypes';
import { common, core, definition, elements, imported, value } from './NestSyntax';

export type Enhancer = 'guard' | 'interceptor' | 'pipe';
export type Binding = { conditional?: boolean; ids?: number[] };

const enhancerKinds: Record<string, Enhancer> = { UseGuards: 'guard', UseInterceptors: 'interceptor', UsePipes: 'pipe' };
// @nestjs/common decorators that only define reflect metadata. SerializeOptions returns
// SetMetadata(CLASS_SERIALIZER_OPTIONS, options) (serializer/decorators/serialize-options.decorator.js).
const inert = new Set(['Controller', 'Version', 'HttpCode', 'Header', 'Redirect', 'SetMetadata', 'Render',
  'SerializeOptions', 'Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options', 'All', 'Search', 'Sse']);

// The decorator factory body: a function returning one expression, or a const initializer.
function factoryOf(callee: Node | undefined) {
  const decl = definition(callee);
  const initializer = Node.isVariableDeclaration(decl) ? value(decl.getInitializer()) : undefined;
  const factory = Node.isFunctionDeclaration(decl) ? decl :
    Node.isArrowFunction(initializer) || Node.isFunctionExpression(initializer) ? initializer : undefined;
  const body = factory?.getBody();
  const statements = Node.isBlock(body) ? body.getStatements() : [];
  const inner = Node.isBlock(body) ?
    statements.length === 1 && Node.isReturnStatement(statements[0]) ? statements[0].getExpression() : undefined : body;
  return { factory, initializer, inner };
}

// A decorator that only sets metadata adds no request layer: SetMetadata, a verified
// metadata-only @nestjs/common decorator, Reflector.createDecorator (core/services/reflector.service.js
// calls only SetMetadata), or a factory returning one of those or applyDecorators of only those.
export function metadataDecorator(callee: Node | undefined, depth = 0): boolean {
  const name = common(callee);
  if (name) return inert.has(name);
  if (!callee || depth > 8) return false;
  const { initializer, inner } = factoryOf(callee);
  if (Node.isCallExpression(initializer)) {
    const target = initializer.getExpression();
    return Node.isPropertyAccessExpression(target) && target.getName() === 'createDecorator' &&
      core(target.getExpression()) === 'Reflector';
  }
  if (!Node.isCallExpression(inner)) return false;
  if (common(inner.getExpression()) === 'SetMetadata') return true;
  return common(inner.getExpression()) === 'applyDecorators' && inner.getArguments().every(child =>
    Node.isCallExpression(child) ? metadataDecorator(child.getExpression(), depth + 1) : metadataDecorator(child, depth + 1));
}

export class NestModel {
  layers: BackendLayer[] = [];
  issues: BackendIssue[] = [];
  notes = new Set<string>(['# not shown: Nest default body parsers']);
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
      const external = callee?.getSymbol()?.getDeclarations().some(entry => {
        if (!Node.isImportSpecifier(entry) && !Node.isImportClause(entry)) return false;
        const path = entry.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue() ?? "";
        return !path.startsWith('.') && !path.startsWith('/');
      });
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
        def: defSite && [defSite.file, defSite.line], via,
        flags: context.conditional ? ['cond'] : undefined
      }));
    }
    return output;
  }

  decorators(node: { getDecorators(): import('ts-morph').Decorator[] }, scope: 'controller' | 'method', ids: number[]) {
    const out: Record<Enhancer, number[]> = { guard: [], interceptor: [], pipe: [] };
    const read = (call: CallExpression, binding: Node, composite?: string) => {
      const name = common(call.getExpression());
      const kind = name && enhancerKinds[name];
      if (kind) out[kind].push(...this.bind(call.getArguments(), kind, scope, binding,
        [`@${name}`, ...composite ? [`via @${composite}`] : []], { ids }));
      return !!kind || !!name && inert.has(name);
    };
    // TypeScript invokes stacked decorators from bottom to top.
    for (const decorator of node.getDecorators().reverse()) {
      const call = decorator.getCallExpression();
      if (call && read(call, decorator)) continue;
      const callee = call?.getExpression() ?? decorator.getExpression();
      const name = common(callee);
      if (name === 'UseFilters') {
        this.notes.add('# not shown: exception filters (error path)');
        continue;
      }
      if (name && inert.has(name) || imported(callee, '@nestjs/swagger') || metadataDecorator(callee)) continue;
      const { factory, inner } = factoryOf(callee);
      if (Node.isCallExpression(inner) && factory && !factory.getParameters().length &&
          common(inner.getExpression()) === 'applyDecorators') {
        for (const child of inner.getArguments()) {
          if (!Node.isCallExpression(child) || !read(child, decorator, decorator.getName()) &&
              !metadataDecorator(child.getExpression())) {
            this.issue(`custom decorator ${decorator.getName()} not resolved`, decorator, ids);
          }
        }
      } else this.issue(`custom decorator ${decorator.getName()} not resolved`, decorator, ids);
    }
    return out;
  }
}

export function classValue(node: Node | undefined): ClassDeclaration | undefined {
  const resolved = value(node);
  const decl = definition(resolved);
  if (Node.isClassDeclaration(decl)) return decl;
}
