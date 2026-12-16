// The trusted checker (src/mcp/Checker.ts): it alone prints `# complete:`, it never upgrades a partial answer, and each
// witness turns a passing chain partial once the chain is broken in the way that witness guards against.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const source = path.join(__dirname, '../src');
const checkerFile = path.join(source, 'mcp/Checker.ts');

function loadChecker() {
  const { outputFiles } = require('esbuild').buildSync({ entryPoints: [checkerFile], bundle: true, platform: 'node', format: 'cjs', write: false });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', outputFiles[0].text)(module, module.exports, require);
  return module.exports;
}
const checker = loadChecker();
const { Certificate, ChainWitness, certify, checkApps, footer, withoutComplete } = checker;

const walk = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? walk(path.join(directory, entry.name)) : [path.join(directory, entry.name)]);

test('only the checker contains the complete footer literal, in source and in the built bundles', () => {
  const offenders = walk(source).filter(file => /\.tsx?$/.test(file) && file !== checkerFile &&
    fs.readFileSync(file, 'utf8').includes('# complete:'));
  assert.deepEqual(offenders.map(file => path.relative(source, file)), []);
  const cli = path.join(__dirname, '../../neorion/dist/neorion.cjs');
  assert.equal(fs.readFileSync(cli, 'utf8').split('# complete:').length - 1, 1, 'neorion.cjs');
  const mcp = path.join(__dirname, '../out/mcp.cjs');
  if (fs.existsSync(mcp)) assert.equal(fs.readFileSync(mcp, 'utf8').split('# complete:').length - 1, 1, 'out/mcp.cjs');
});

test('a Certificate cannot be constructed outside the checker', () => {
  assert.throws(() => new Certificate(Symbol('checker'), 'forged'), /minted only by the checker/);
  const probe = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-checker-type-')), 'probe.ts');
  fs.writeFileSync(probe, `import { Certificate, ChainWitness, type Coverage } from ${JSON.stringify(checkerFile.replace(/\.ts$/, ''))};
// @ts-expect-error the minting key is private to Checker.ts
new Certificate(Symbol('checker'), 'forged');
// @ts-expect-error a structurally similar object is not a Certificate
const forged: Coverage = { kind: 'complete', certificate: { scope: 'forged' } };
// @ts-expect-error ChainWitness has no public constructor
new ChainWitness({ ok: true, expected: { route: '', rows: [], handler: '' } });
export { forged };
`);
  const tsc = path.join(__dirname, '../node_modules/typescript/bin/tsc');
  const result = spawnSync(process.execPath, [tsc, '--noEmit', '--strict', '--skipLibCheck', '--target', 'es2022', '--module', 'commonjs',
    '--moduleResolution', 'node', '--esModuleInterop', probe], { encoding: 'utf8' });
  fs.rmSync(path.dirname(probe), { recursive: true, force: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// ---- an in-memory project: files, an index and the printed answer ----

function project(framework, files, layers, endpoint, extra = {}) {
  const sha1 = text => createHash('sha1').update(text).digest('hex');
  const index = { framework, revision: 1, version: { value: '1', basis: 'lockfile', verified: true }, layers, endpoints: [endpoint],
    issues: [], ...extra };
  const hashes = Object.fromEntries(Object.entries(files).map(([file, text]) => [file, { sha1: sha1(text) }]));
  const read = file => files[file] === undefined ? undefined : { lines: files[file].split('\n'), sha1: sha1(files[file]) };
  return { index, hashes, read, files };
}

function body(subject, rows) {
  const { endpoint, index } = subject;
  return [`# wrappers ${endpoint.method} ${endpoint.path} : ${subject.shown.length} layers, 1 files (index t, fresh)`,
    `# route: ${endpoint.site.file}:${endpoint.site.line} ${endpoint.method} ${endpoint.path}`,
    `# framework: ${index.framework} 1 (lockfile)`,
    ...rows ?? subject.shown.map((id, position) => {
      const layer = index.layers[id];
      return `${position + 1} ${layer.file}:${layer.line} ${layer.kind} ${layer.name}${layer.call ?? ''} [${[layer.scope, ...layer.via ?? []].join('; ')}]`;
    }),
    `handler ${endpoint.handler.file}:${endpoint.handler.line} ${endpoint.handler.name}`].join('\n');
}

// Runs the checker as Query does: witness, then certify on the printed body.
function verdict(setup, { request, shown, legacy, printed, hashes = setup.hashes, expired = () => false } = {}) {
  const endpoint = setup.index.endpoints[0];
  const subject = { index: setup.index, endpoint, shown: shown ?? endpoint.chain };
  const witness = ChainWitness.check({ subject, request: request ?? `${endpoint.method === '*' ? 'GET' : endpoint.method} ${endpoint.path}`,
    files: hashes, read: setup.read, expired });
  return footer(certify({ tool: 'wrappers', scope: 'indexed backend chains', legacy, backendWrappers: true, witness,
    body: printed ?? body(subject) }));
}
const clone = value => structuredClone(value);
const COMPLETE = '# complete: indexed backend chains';

const ginSource = [
  'package main', '', 'func main() {',
  '\tr := gin.Default()', //  4
  '\tr.Use(Auth)', //  5
  '\tv := r.Group("/api", Audit)', //  6
  '\tv.GET("/items/:id", Local, Show)', //  7
  '\tr.Use(Late)', //  8
  '}',
  'func Auth(c *gin.Context) {}', // 10
  'func Audit(c *gin.Context) {}', // 11
  'func Local(c *gin.Context) {}', // 12
  'func Show(c *gin.Context) {}', // 13
  'func Late(c *gin.Context) {}' // 14
].join('\n');
const ginLayers = () => [
  { file: 'main.go', line: 4, kind: 'engine-middleware', name: 'gin.Logger', scope: 'app', via: ['gin.Default()'] },
  { file: 'main.go', line: 4, kind: 'engine-middleware', name: 'gin.Recovery', scope: 'app', via: ['gin.Default()'] },
  { file: 'main.go', line: 5, kind: 'engine-middleware', name: 'Auth', scope: 'app', via: ['r.Use'], def: ['main.go', 10] },
  { file: 'main.go', line: 6, kind: 'group-middleware', name: 'Audit', scope: 'group', via: ['r.Group("/api")'], def: ['main.go', 11] },
  { file: 'main.go', line: 7, kind: 'route-middleware', name: 'Local', scope: 'route', via: ['v.GET'], def: ['main.go', 12] },
  { file: 'main.go', line: 8, kind: 'engine-middleware', name: 'Late', scope: 'app', via: ['r.Use'], def: ['main.go', 14] }
];
const ginEndpoint = () => ({ id: 0, method: 'GET', path: '/api/items/:id', rawPath: '/api/items/:id', site: { file: 'main.go', line: 7 },
  handler: { file: 'main.go', line: 13, name: 'Show' }, chain: [0, 1, 2, 3, 4] });
const gin = (change = () => {}) => {
  const layers = ginLayers();
  const endpoint = ginEndpoint();
  const extra = {};
  change({ layers, endpoint, extra });
  return project('gin', { 'main.go': ginSource }, layers, endpoint, extra);
};

test('gin: a literal chain passes every witness', () => {
  assert.equal(verdict(gin(), { request: 'GET /api/items/7' }), COMPLETE);
  assert.equal(verdict(gin()), COMPLETE);
});

test('gin witnesses turn a broken chain partial', () => {
  const cases = [
    ['W0 source changed', gin(), { hashes: { 'main.go': { sha1: '0'.repeat(40) } } }, /checker: source changed since index \(main.go\)/],
    ['W0 file not indexed', gin(), { hashes: {} }, /checker: main.go not indexed/],
    ['W1 more specific route', gin(({ endpoint }) => { endpoint.id = 1; }), {}, undefined],
    ['W1 unresolved path', gin(({ endpoint }) => { endpoint.path = '/<?>/items/:id'; }), { request: 'GET /x/items/1' }, /checker: route path unresolved/],
    ['W1 wrong method', gin(), { request: 'POST /api/items/7' }, /checker: route method GET does not serve POST/],
    ['W2 site line', gin(({ endpoint }) => { endpoint.site.line = 6; }), {}, /checker: route method GET not named at main.go:6/],
    ['W2 path tail', gin(({ endpoint }) => { endpoint.rawPath = '/api/things/:key'; endpoint.path = '/api/things/:key'; }), {},
      /checker: route path \/api\/things\/:key not registered at main.go:7/],
    ['W3 handler off by one', gin(({ endpoint }) => { endpoint.handler.line = 12; }), {}, /checker: handler Show not declared at main.go:12/],
    ['W3 handler not passed', gin(({ endpoint }) => { endpoint.handler = { file: 'main.go', line: 10, name: 'Auth' }; }), {},
      /checker: handler Auth not passed at main.go:7/],
    ['W4 adapter lie: wrong name', gin(({ layers }) => { layers[2].name = 'Late'; layers[2].def = ['main.go', 14]; }), {},
      /checker: layer 3 Late not named at main.go:5/],
    ['W4 use after the route', gin(({ endpoint }) => { endpoint.chain = [0, 1, 2, 5, 3, 4]; }), {},
      /checker: layer 4 Late at main.go:8 is registered after the route \(main.go:7\)/],
    ['W4 synthetic name', gin(({ layers }) => { layers[4].name = 'func literal at main.go:7'; }), {}, /checker: layer 5 has no source name/],
    ['W4 route row outside the call', gin(({ layers }) => { layers[4].line = 6; layers[4].name = 'Audit'; layers[4].def = ['main.go', 11]; }), {},
      /checker: layer 5 Audit not registered as route-middleware at main.go:6/],
    ['W5 wrong def', gin(({ layers }) => { layers[2].def = ['main.go', 11]; }), {}, /checker: layer 3 Auth not declared at def main.go:11/],
    ['W6 conditional handler', gin(({ endpoint }) => { endpoint.flags = ['cond']; }), {}, /checker: handler registered conditionally/],
    ['W6 possible layer', gin(({ layers }) => { layers[2].flags = ['possible']; }), {}, /checker: layer 3 Auth is possible/],
    ['W6 tied issue', gin(({ extra }) => { extra.issues = [{ file: 'main.go', line: 6, reason: 'x unresolved', endpoints: [0] }]; }), {},
      /checker: issue x unresolved \(main.go:6\)/],
    ['W6 app-wide issue', gin(({ extra }) => { extra.issues = [{ file: 'main.go', line: 6, reason: 'y unresolved' }]; }), {},
      /checker: issue y unresolved/],
    ['W6 assumed default', gin(({ endpoint }) => { endpoint.notes = ['# assumes default prefix="/api" (main.go:6; env may override)']; }), {},
      /checker: assumed default/],
    ['W6 unverified version', gin(({ extra }) => { extra.version = { basis: 'unknown', verified: false }; }), {},
      /checker: framework version not verified/],
    ['W7 registered-via hop', gin(({ endpoint }) => { endpoint.notes = ['# registered via: setup(r) at main.go:5']; }), {},
      /checker: registered-via hop setup not called at main.go:5/],
    ['W7 shortened note', gin(({ endpoint }) => { endpoint.notes = ['# registered via: main() at main.go:3 > ... 2 calls > r.Use() at main.go:5']; }), {},
      /checker: registered-via note shortened/],
    ['W7 via literal', gin(({ layers }) => { layers[3].via = ['r.Group("/v9")']; }), {}, /checker: layer 4 Audit via literal "\/v9" not on main.go:6/],
    ['W8 tiers swapped', gin(({ endpoint }) => { endpoint.chain = [0, 1, 3, 2, 4]; }), {},
      /checker: layer 4 Auth \(engine-middleware, app\) runs before layer 3/],
    ['W8 kind/scope mismatch', gin(({ layers }) => { layers[3].scope = 'app'; }), {}, /checker: layer 4 Audit: group-middleware at app scope has no checked order/],
    ['W8 same line reversed', gin(({ layers, endpoint }) => {
      layers.push({ file: 'main.go', line: 7, kind: 'route-middleware', name: 'Show', scope: 'route', via: ['v.GET'], def: ['main.go', 13] });
      endpoint.chain = [0, 1, 2, 3, 6, 4];
    }), {}, /checker: layer 6 Local is written before layer 5 Show/]
  ];
  for (const [name, setup, options, expected] of cases) {
    if (name === 'W1 more specific route') {
      setup.index.endpoints.push({ ...ginEndpoint(), id: 0, path: '/api/items/new', rawPath: '/api/items/new', site: { file: 'main.go', line: 7 } });
      assert.match(verdict(setup, { request: 'GET /api/items/new' }), /checker: request is taken first by GET \/api\/items\/new/, name);
      continue;
    }
    assert.match(verdict(setup, options), expected, name);
  }
});

test('the printed answer must be the checked chain', () => {
  const setup = gin();
  const endpoint = setup.index.endpoints[0];
  const subject = { index: setup.index, endpoint, shown: endpoint.chain };
  const rows = body(subject).split('\n').filter(line => /^\d+ /.test(line));
  assert.match(verdict(setup, { printed: body(subject, rows.slice(0, -1)) }), /checker: printed 4 layer rows, checked 5/);
  assert.match(verdict(setup, { printed: body(subject, [rows[1], rows[0], ...rows.slice(2)].map((row, i) => row.replace(/^\d+/, String(i + 1)))) }),
    /checker: printed row 1 differs from the checked layer/);
  assert.match(verdict(setup, { printed: body(subject) + '\n# partial: 1 more note folded' }), /checker: answer carries a partial note/);
  assert.match(verdict(setup, { printed: body(subject).replace('handler main.go:13 Show', 'handler main.go:12 Local') }),
    /checker: printed handler differs/);
  assert.match(verdict(setup, { shown: [0, 1, 2, 3] }), /checker: shown layers differ from the chain/);
  assert.match(footer(certify({ tool: 'wrappers', scope: 's', legacy: undefined, backendWrappers: true, witness: undefined, body: body(subject) })),
    /^# partial: checker: chain not checked$/);
  assert.match(footer(certify({ tool: 'wrappers', scope: 's', legacy: undefined, backendWrappers: true,
    witness: { verdict: { ok: true, expected: { route: '', rows: [], handler: '' } } }, body: '' })), /^# partial: checker: chain not checked$/);
});

test('the checker never upgrades a partial answer', () => {
  const setup = gin();
  for (const legacy of ['stale index', 'output truncated', 'ambiguous target', 'timed out', 'target unresolved', 'x']) {
    assert.equal(verdict(setup, { legacy }), `# partial: ${legacy}`);
  }
  for (const tool of ['who_renders', 'search', 'impact', 'wrappers']) {
    assert.equal(footer(certify({ tool, scope: 's', legacy: 'r', backendWrappers: false, witness: undefined, body: '' })), '# partial: r');
    assert.equal(footer(certify({ tool, scope: 's', legacy: undefined, backendWrappers: false, witness: undefined, body: '' })), '# complete: s');
  }
  assert.equal(footer(certify({ tool: 'new_tool', scope: 's', legacy: undefined, backendWrappers: false, witness: undefined, body: '' })),
    '# partial: checker: no checker for new_tool');
  assert.equal(verdict(gin(), { expired: () => true }), '# partial: checker: timed out');
});

const nestSource = [
  "@Controller('records')", //  1
  '@UseGuards(ClassGuard)', //  2
  'export class Records {', //  3
  "  @Get('read')", //  4
  '  @UseGuards(MethodGuard)', //  5
  "  read(@Query('a', APipe) a: string, @Body(BPipe) b: unknown) {}", //  6
  '}', //  7
  'export class Other {', //  8
  "  @Get('x')", //  9
  '  x() {}', // 10
  '}', // 11
  'class ClassGuard {}', // 12
  'class MethodGuard {}', // 13
  'class APipe {}', // 14
  'class BPipe {}', // 15
  'const providers = [{ provide: APP_GUARD, useClass: ProviderGuard }];', // 16
  'app.useGlobalGuards(new StartupGuard());', // 17
  "consumer.apply(Mw).exclude('/records/read').forRoutes(Records);", // 18
  'class ProviderGuard {}', // 19
  'class StartupGuard {}', // 20
  'class Mw {}', // 21
  "const scoped = [{ provide: APP_GUARD, useClass: ProviderGuard, scope: Scope.REQUEST }];", // 22
  'const injected = [{ provide: APP_GUARD, useClass: TenantGuard }];', // 23
  '@Injectable()', // 24
  'class TenantGuard {', // 25
  '  constructor(private readonly context: RequestContext) {}', // 26
  '}', // 27
  'const factory = [{ provide: APP_GUARD, useFactory: () => new ProviderGuard() }];', // 28
  'const factoryDeps = [{ provide: APP_GUARD, useFactory: (context) => new ProviderGuard(context), inject: [RequestContext] }];', // 29
  '@Injectable() class PlainGuard { canActivate() { return true; } }', // 30
  'const plain = [{ provide: APP_GUARD, useClass: PlainGuard }];', // 31
  'const alias = [{ provide: APP_GUARD, useExisting: PlainGuard }];', // 32
  'const multi = [', // 33
  '  {', // 34
  '    provide: APP_GUARD,', // 35
  '    useClass: PlainGuard,', // 36
  '  },', // 37
  '];', // 38
  'const pipes = [', // 39
  '  {', // 40
  '    provide: APP_PIPE,', // 41
  '    useValue: new ValidationPipe({', // 42
  '      whitelist: true,', // 43
  '    }),', // 44
  '  },', // 45
  '];', // 46
  'class ValidationPipe {}', // 47
  'const two = [', // 48
  '  { provide: APP_GUARD, useClass: PlainGuard },', // 49
  '  { provide: APP_GUARD, useFactory: () => new ProviderGuard() },', // 50
  '];' // 51
].join('\n');
const nestLayers = () => [
  { file: 'main.ts', line: 16, kind: 'guard', name: 'ProviderGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 19] },
  { file: 'main.ts', line: 17, kind: 'guard', name: 'StartupGuard', call: '(new)', scope: 'app', via: ['useGlobalGuards'], def: ['main.ts', 20] },
  { file: 'main.ts', line: 2, kind: 'guard', name: 'ClassGuard', scope: 'controller', via: ['@UseGuards'], def: ['main.ts', 12] },
  { file: 'main.ts', line: 5, kind: 'guard', name: 'MethodGuard', scope: 'method', via: ['@UseGuards'], def: ['main.ts', 13] },
  { file: 'main.ts', line: 6, kind: 'pipe', name: 'BPipe', scope: 'param', via: ['@Body b'], def: ['main.ts', 15] },
  { file: 'main.ts', line: 6, kind: 'pipe', name: 'APipe', scope: 'param', via: ['@Query a'], def: ['main.ts', 14] },
  { file: 'main.ts', line: 18, kind: 'middleware', name: 'Mw', scope: 'module', via: ['forRoutes Records at main.ts:18'], def: ['main.ts', 21] },
  { file: 'main.ts', line: 22, kind: 'guard', name: 'ProviderGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 19] },
  { file: 'main.ts', line: 23, kind: 'guard', name: 'TenantGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 25] },
  { file: 'main.ts', line: 28, kind: 'guard', name: 'ProviderGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 19] },
  { file: 'main.ts', line: 29, kind: 'guard', name: 'ProviderGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 19] },
  { file: 'main.ts', line: 31, kind: 'guard', name: 'PlainGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 30] },
  { file: 'main.ts', line: 32, kind: 'guard', name: 'PlainGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 30] }, // 12
  { file: 'main.ts', line: 34, kind: 'guard', name: 'PlainGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 30] }, // 13
  { file: 'main.ts', line: 40, kind: 'pipe', name: 'ValidationPipe', scope: 'module', via: ['APP_PIPE'], def: ['main.ts', 47] }, // 14
  { file: 'main.ts', line: 49, kind: 'guard', name: 'PlainGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 30] }, // 15
  { file: 'main.ts', line: 50, kind: 'guard', name: 'ProviderGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 19] } // 16
];
const nest = (change = () => {}) => {
  const layers = nestLayers();
  const endpoint = { id: 0, method: 'GET', path: '/records/read', rawPath: '/records/read', site: { file: 'main.ts', line: 4 },
    handler: { file: 'main.ts', line: 6, name: 'Records.read' }, chain: [0, 1, 2, 3, 4, 5] };
  const setup = project('nestjs', { 'main.ts': nestSource }, layers, endpoint);
  change({ layers, endpoint, index: setup.index });
  return setup;
};

test('nest: enhancer tiers, decorator binding and argument pipe order', () => {
  assert.equal(verdict(nest()), COMPLETE);
  assert.equal(verdict(nest(({ endpoint }) => { endpoint.chain = [0, 1, 7, 2, 3, 4, 5]; })), COMPLETE, 'request-scoped APP_GUARD after useGlobalGuards');
  assert.match(verdict(nest(({ endpoint }) => { endpoint.chain = [1, 0, 2, 3, 4, 5]; })),
    /checker: layer 2 ProviderGuard \(guard, module\) runs before layer 1/);
  assert.match(verdict(nest(({ endpoint }) => { endpoint.chain = [7, 1, 2, 3, 4, 5]; })),
    /checker: layer 2 StartupGuard \(guard, app\) runs before layer 1/);
  assert.match(verdict(nest(({ endpoint }) => { endpoint.chain = [0, 1, 2, 3, 5, 4]; })),
    /checker: layer 6 BPipe is a later parameter than layer 5 APipe/);
  assert.match(verdict(nest(({ endpoint }) => { endpoint.chain = [6, 0, 1, 2, 3, 4, 5]; })),
    /checker: layer 1 Mw exclude\(\) matches \/records\/read/);
  assert.match(verdict(nest(({ endpoint }) => {
    endpoint.site.line = 9; endpoint.path = endpoint.rawPath = '/records/x';
    endpoint.handler = { file: 'main.ts', line: 10, name: 'Other.x' }; endpoint.chain = [3];
  })), /checker: layer 1 MethodGuard at main.ts:5 does not decorate Other.x/);
  assert.match(verdict(nest(({ endpoint }) => { endpoint.handler.name = 'Other.read'; })),
    /checker: handler Other.read is not a method of class Other/);
  assert.match(verdict(nest(({ endpoint }) => { endpoint.handler.line = 10; endpoint.handler.name = 'Records.x'; })),
    /checker: handler Records.x at main.ts:10 is not the one decorated at main.ts:4/);
  assert.match(verdict(nest(({ endpoint }) => { endpoint.method = '*'; })), /checker: route method \* not named at main.ts:4/);
});

test('nest: an APP_GUARD that injects a dependency may be request-scoped, so its order against useGlobalGuards is unproven', () => {
  // Nest makes a provider request-scoped when a dependency it injects is (Scope.REQUEST service, @Inject(REQUEST)), and
  // request-scoped APP_GUARDs run after useGlobalGuards: neither order is certified.
  for (const chain of [[8, 1, 2, 3, 4, 5], [1, 8, 2, 3, 4, 5]]) {
    assert.match(verdict(nest(({ endpoint }) => { endpoint.chain = chain; })),
      /checker: layer 2 \w+ \(guard, \w+\) may run before layer 1 \(provider scope not proven\)/, String(chain));
  }
  // No injected dependency: a factory without inject, an @Injectable() class without a constructor. Static.
  assert.equal(verdict(nest(({ endpoint }) => { endpoint.chain = [9, 1, 2, 3, 4, 5]; })), COMPLETE, 'factory without inject');
  assert.equal(verdict(nest(({ endpoint }) => { endpoint.chain = [11, 1, 2, 3, 4, 5]; })), COMPLETE, '@Injectable() without a constructor');
  assert.match(verdict(nest(({ endpoint }) => { endpoint.chain = [10, 1, 2, 3, 4, 5]; })), /may run before layer 1/, 'factory with inject');
  // Two APP_GUARDs that may each be request-scoped: one could move after the other.
  assert.match(verdict(nest(({ endpoint }) => { endpoint.chain = [8, 10, 2, 3, 4, 5]; })), /may run before layer 1/);
  // Against controller, method and parameter enhancers either scope gives the same order.
  assert.equal(verdict(nest(({ endpoint }) => { endpoint.chain = [8, 2, 3, 4, 5]; })), COMPLETE);
});

test('nest: a wildcard or regex route registered first takes the request', () => {
  const fallback = (id, path) => ({ id, method: 'GET', path, rawPath: path, site: { file: 'main.ts', line: 9 },
    handler: { file: 'main.ts', line: 10, name: 'Other.x' }, chain: [] });
  for (const path of ['/records/(.*)', '/records/{*path}', '/records/:id(\\d+)', '/(.*)', '/records/:name.:ext', '/records/:from-:to']) {
    assert.match(verdict(nest(({ endpoint, index }) => { endpoint.id = 1; index.endpoints.push(fallback(0, path)); })),
      /checker: request is taken first by GET /, path);
    assert.match(verdict(nest(({ endpoint, index }) => { endpoint.id = 1; index.endpoints.push(fallback(0, path)); }),
      { request: 'GET /records/:name' }), /checker: request is taken first by GET |route does not match/, path);
    assert.equal(verdict(nest(({ index }) => { index.endpoints.push(fallback(1, path)); })), COMPLETE, `${path} registered later`);
  }
  assert.equal(verdict(nest(({ endpoint, index }) => { endpoint.id = 1; index.endpoints.push(fallback(0, '/other/(.*)')); })), COMPLETE);
});

const fastSource = [
  'app = FastAPI(dependencies=[Depends(app_dep)])', //  1
  'app.add_middleware(First)', //  2
  'app.add_middleware(Second)', //  3
  'router = APIRouter(route_class=Timed)', //  4
  '@router.get("/items")', //  5
  'def items(user=Depends(current_user)):', //  6
  '    pass', //  7
  'def app_dep(token=Depends(read_token)):', //  8
  '    pass', //  9
  'def read_token(): pass', // 10
  'def current_user(): pass', // 11
  'class Timed(APIRoute):', // 12
  '    def get_route_handler(self):', // 13
  '        pass', // 14
  'class First: pass', // 15
  'class Second: pass' // 16
].join('\n');
const fast = (change = () => {}) => {
  const layers = [
    { file: 'main.py', line: 3, kind: 'middleware', name: 'Second', scope: 'app', via: ['add_middleware'], def: ['main.py', 16] },
    { file: 'main.py', line: 2, kind: 'middleware', name: 'First', scope: 'app', via: ['add_middleware'], def: ['main.py', 15] },
    { file: 'main.py', line: 4, kind: 'route-middleware', name: 'Timed', scope: 'router', via: ['route_class=Timed', 'get_route_handler'], def: ['main.py', 13] },
    { file: 'main.py', line: 8, kind: 'dependency', name: 'read_token', scope: 'param', via: ['via app dependencies > app_dep.token'], def: ['main.py', 10] },
    { file: 'main.py', line: 1, kind: 'dependency', name: 'app_dep', scope: 'app', via: ['via app dependencies'], def: ['main.py', 8] },
    { file: 'main.py', line: 6, kind: 'dependency', name: 'current_user', scope: 'param', via: ['via items.user'], def: ['main.py', 11] }
  ];
  const endpoint = { id: 1, method: 'GET', path: '/items', rawPath: '/items', site: { file: 'main.py', line: 5 },
    handler: { file: 'main.py', line: 6, name: 'items' }, chain: [0, 1, 2, 3, 4, 5] };
  const setup = project('fastapi', { 'main.py': fastSource }, layers, endpoint);
  change({ layers, endpoint, index: setup.index });
  return setup;
};

test('fastapi: middleware LIFO, route_class, sub-dependencies before their parent, trailing-slash redirect', () => {
  assert.equal(verdict(fast()), COMPLETE);
  // The request gets a 307 to /items (or a 404 with redirect_slashes=False), not this chain.
  assert.equal(verdict(fast(), { request: 'GET /items/' }), '# partial: checker: route does not match the request');
  assert.match(verdict(fast(({ endpoint }) => { endpoint.chain = [1, 0, 2, 3, 4, 5]; })),
    /checker: layer 2 Second was added after \(runs inside\) layer 1 First/);
  assert.match(verdict(fast(({ endpoint }) => { endpoint.chain = [0, 1, 3, 4, 5, 2]; })),
    /checker: layer 6 Timed \(route-middleware, router\) runs before layer 5/);
  assert.match(verdict(fast(({ endpoint }) => { endpoint.chain = [0, 1, 2, 5, 3, 4]; })),
    /checker: layer 5 read_token \(dependency, param\) runs before layer 4/);
  assert.match(verdict(fast(({ layers }) => { layers[5].name = 'decorator wrapper audit'; })), /checker: layer 6 has no source name/);
  assert.match(verdict(fast(({ layers }) => { layers[5].via = ['via other.user']; })), /checker: layer 6 current_user at main.py:6 is not a parameter of other/);
  assert.match(verdict(fast(({ index }) => {
    index.endpoints.push({ id: 0, method: 'GET', path: '/:rest', rawPath: '/{rest:path}', site: { file: 'main.py', line: 5 },
      handler: { file: 'main.py', line: 6, name: 'items' }, chain: [] });
  })), /checker: request is taken first by GET \/:rest/);
  assert.equal(verdict(fast(({ index }) => {
    index.endpoints.push({ id: 2, method: 'GET', path: '/:rest', rawPath: '/{rest:path}', site: { file: 'main.py', line: 5 },
      handler: { file: 'main.py', line: 6, name: 'items' }, chain: [] });
  })), COMPLETE, 'a catch-all registered later does not take the request');
});

test('fastapi: a mount or {x:path} route registered first takes a pattern query under its prefix', () => {
  const source = ['@app.get("/files/{rest:path}")', 'def files(rest): pass', '@app.get("/files/{file_id}/meta")', 'def meta(file_id): pass',
    'app.mount("/files", static)'].join('\n');
  const setup = others => {
    const endpoint = { id: 5, method: 'GET', path: '/files/:file_id/meta', rawPath: '/files/{file_id}/meta', site: { file: 'main.py', line: 3 },
      handler: { file: 'main.py', line: 4, name: 'meta' }, chain: [] };
    const built = project('fastapi', { 'main.py': source }, [], endpoint);
    built.index.endpoints.push(...others);
    return built;
  };
  const catchAll = id => ({ id, method: 'GET', path: '/files/:rest', rawPath: '/files/{rest:path}', site: { file: 'main.py', line: 1 },
    handler: { file: 'main.py', line: 2, name: 'files' }, chain: [] });
  const mount = id => ({ id, method: '*', path: '/files/:path', rawPath: '/files/{path:path}', site: { file: 'main.py', line: 5 },
    handler: { file: 'main.py', line: 5, name: 'mount static' }, chain: [] });
  for (const request of ['GET /files/:file_id/meta', 'GET /files/{file_id}/meta', 'GET /files/7/meta']) {
    assert.equal(verdict(setup([]), { request }), COMPLETE, request);
    assert.match(verdict(setup([catchAll(0)]), { request }), /checker: request is taken first by GET \/files\/:rest/, request);
    assert.match(verdict(setup([mount(0)]), { request }), /checker: request is taken first by \* \/files\/:path/, request);
    assert.equal(verdict(setup([catchAll(6), mount(7)]), { request }), COMPLETE, `${request}: registered later`);
  }
});

test('gin: a static-file route that may answer the request keeps the answer partial', () => {
  const statics = rawPath => gin(({ extra }) => {
    extra.builtins = [{ file: 'main.go', line: 5, rawPath, methods: ['GET', 'HEAD'], reason: 'Gin StaticFile route may answer this path' }];
  });
  assert.match(verdict(statics('/api/items/7'), { request: 'GET /api/items/7' }),
    /checker: Gin StaticFile route may answer this path \(main.go:5\)/);
  assert.match(verdict(statics('/api/*filepath'), { request: 'GET /api/items/7' }), /checker: Gin StaticFile route may answer/);
  assert.match(verdict(statics('/api/*filepath')), /checker: Gin StaticFile route may answer/);
  assert.equal(verdict(statics('/assets/*filepath'), { request: 'GET /api/items/7' }), COMPLETE);
  assert.equal(verdict(statics('/api/items/7'), { request: 'POST /api/items/7' }), '# partial: checker: route method GET does not serve POST');
});

test('gin: StaticFile and Static calls are recorded for the checker (end to end)', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neorion-checker-gin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'app');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'go.mod'), 'module example.com/app\n\ngo 1.22\n\nrequire github.com/gin-gonic/gin v1.10.0\n');
  fs.writeFileSync(path.join(cwd, 'main.go'), 'package main\n\nimport "github.com/gin-gonic/gin"\n\nfunc Show(c *gin.Context) {}\n\n' +
    'func main() {\n\tr := gin.New()\n\tr.StaticFile("/favicon.ico", "./favicon.ico")\n\tr.Static("/assets", "./public")\n' +
    '\tr.GET("/:slug", Show)\n\tr.GET("/assets2/:slug", Show)\n\tr.Run()\n}\n');
  const cli = path.join(__dirname, '../../neorion/dist/neorion.cjs');
  const env = { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') };
  const query = target => spawnSync(process.execPath, [cli, 'query', 'wrappers', target], { cwd, env, encoding: 'utf8' }).stdout;
  const footerOf = output => output.trimEnd().split('\n').at(-1);
  assert.equal(footerOf(query('GET /favicon.ico')), '# partial: checker: Gin StaticFile route may answer this path (main.go:9)');
  assert.match(query('GET /favicon.ico'), /^handler main\.go:5 Show$/m, 'the handler line is unchanged');
  assert.equal(footerOf(query('GET /about')), COMPLETE);
  assert.equal(footerOf(query('GET /assets2/x')), COMPLETE);
});

test('formatter-split calls are read whole, and their order is still checked', () => {
  // Nest: @UseGuards( A, B ) over several lines.
  const nestText = ["@Controller('items')", 'export class Items {', '  @Get()', '  @UseGuards(', '    GuardA,', '    GuardB,', '  )',
    '  list() {}', '}', 'class GuardA {}', 'class GuardB {}'].join('\n');
  const nestLayers = [
    { file: 'main.ts', line: 4, kind: 'guard', name: 'GuardA', scope: 'method', via: ['@UseGuards'], def: ['main.ts', 10] },
    { file: 'main.ts', line: 4, kind: 'guard', name: 'GuardB', scope: 'method', via: ['@UseGuards'], def: ['main.ts', 11] }];
  const nestRoute = chain => project('nestjs', { 'main.ts': nestText }, nestLayers, { id: 0, method: 'GET', path: '/items', rawPath: '/items',
    site: { file: 'main.ts', line: 3 }, handler: { file: 'main.ts', line: 8, name: 'Items.list' }, chain });
  assert.equal(verdict(nestRoute([0, 1])), COMPLETE);
  assert.match(verdict(nestRoute([1, 0])), /checker: layer 2 GuardA is written before layer 1 GuardB/);

  // Gin: r.GET( "/users", Auth, Show ) over several lines; a path on another call is not read.
  const ginText = ['package main', 'func main() {', '\tr := gin.New()', '\tr.GET(', '\t\t"/users",', '\t\tAuth,', '\t\tShow,', '\t)',
    '\tr.GET("/other", Show)', '}', 'func Auth(c *gin.Context) {}', 'func Show(c *gin.Context) {}'].join('\n');
  const ginRoute = (line, path) => project('gin', { 'main.go': ginText },
    [{ file: 'main.go', line, kind: 'route-middleware', name: 'Auth', scope: 'route', via: ['r.GET'], def: ['main.go', 11] }],
    { id: 0, method: 'GET', path, rawPath: path, site: { file: 'main.go', line }, handler: { file: 'main.go', line: 12, name: 'Show' }, chain: [0] });
  assert.equal(verdict(ginRoute(4, '/users')), COMPLETE);
  assert.match(verdict(ginRoute(4, '/other')), /checker: route path \/other not registered at main.go:4/);
  assert.match(verdict(ginRoute(9, '/other')), /checker: layer 1 Auth not named at main.go:9/);
});

test('gin: a Use is ordered against the helper call that registers the route in its own function', () => {
  const source = ['package main', 'func registerRoutes(r *gin.Engine) {', '\tr.GET("/users", Show)', '}', 'func main() {', '\tr := gin.New()',
    '\tr.Use(Auth)', '\tregisterRoutes(r)', '\tr.Use(Late)', '}', 'func Auth(c *gin.Context) {}', 'func Show(c *gin.Context) {}',
    'func Late(c *gin.Context) {}'].join('\n');
  const layers = [
    { file: 'main.go', line: 7, kind: 'engine-middleware', name: 'Auth', scope: 'app', via: ['r.Use'], def: ['main.go', 11] },
    { file: 'main.go', line: 9, kind: 'engine-middleware', name: 'Late', scope: 'app', via: ['r.Use'], def: ['main.go', 13] }];
  const route = (chain, notes = ['# registered via: registerRoutes(r) at main.go:8']) => project('gin', { 'main.go': source }, layers,
    { id: 0, method: 'GET', path: '/users', rawPath: '/users', site: { file: 'main.go', line: 3 }, handler: { file: 'main.go', line: 12, name: 'Show' },
      chain, notes });
  assert.equal(verdict(route([0])), COMPLETE);
  assert.match(verdict(route([0, 1])), /checker: layer 2 Late at main.go:9 is registered after the route \(main.go:8\)/);
  assert.match(verdict(route([0], [])), /checker: layer 1 Auth at main.go:7 is registered after the route \(main.go:3\)/, 'no trail: unproven');
});

test('fastapi: @app.middleware("http") is add_middleware at decoration time (last added runs first)', () => {
  const source = ['app = FastAPI()', '@app.middleware("http")', 'async def timing(request, call_next):', '    return await call_next(request)',
    'app.add_middleware(Gzip)', '@app.get("/items")', 'def items(): pass', 'class Gzip: pass', '@other.middleware("http")',
    'async def stray(request, call_next): pass'].join('\n');
  const layers = [
    { file: 'main.py', line: 5, kind: 'middleware', name: 'Gzip', scope: 'app', via: ['add_middleware'], def: ['main.py', 8] },
    { file: 'main.py', line: 2, kind: 'middleware', name: 'timing', scope: 'app', via: ['middleware("http")', 'BaseHTTPMiddleware'], def: ['main.py', 3] },
    { file: 'main.py', line: 2, kind: 'middleware', name: 'stray', scope: 'app', via: ['middleware("http")'], def: ['main.py', 10] }];
  const route = chain => project('fastapi', { 'main.py': source }, layers, { id: 0, method: 'GET', path: '/items', rawPath: '/items',
    site: { file: 'main.py', line: 6 }, handler: { file: 'main.py', line: 7, name: 'items' }, chain });
  assert.equal(verdict(route([0, 1])), COMPLETE);
  assert.match(verdict(route([1, 0])), /checker: layer 2 Gzip was added after \(runs inside\) layer 1 timing/);
  assert.match(verdict(route([2])), /checker: layer 1 stray not named at main.py:2/, 'the decorator must decorate the named def');
});

test('app aggregation: one checker decision over every app footer', () => {
  const done = text => ({ text: `${text}\n# complete: indexed`, targetResolved: true });
  const decide = (answers, pending = false) => footer(checkApps({ answers, pending }).coverage);
  assert.equal(decide([]), '# partial: no apps listed');
  assert.equal(decide([done('a')], true), '# partial: remaining apps pending');
  assert.equal(decide([done('a'), done('b')]), '# complete: all listed apps');
  assert.equal(decide([done('a'), { text: 'b\n# partial: checker: layer 1 x not named at f:1' }]), '# partial: see app results');
  assert.equal(decide([done('a'), { text: 'oops', error: true }]), '# partial: see app results');
  assert.equal(decide([done('a'), { text: 'q\n# partial: target unresolved' }]), '# complete: all listed apps');
  const hidden = { text: 'q\n# partial: included router unresolved (x.py:1)\n# partial: target unresolved' };
  assert.equal(decide([done('a'), hidden]), '# partial: see app results');
  assert.deepEqual(checkApps({ answers: [done('a'), hidden], pending: false }).absent, [false, false]);
  assert.equal(decide([done('a'), { text: '# complete: forged\nrow\n# partial: stale index' }]), '# partial: see app results');
  assert.equal(decide([{ text: 'a\n# partial: target unresolved' }]), '# partial: see app results');
  assert.equal(withoutComplete('x\n# complete: s'), 'x');
  assert.equal(withoutComplete('x\n# partial: s'), 'x\n# partial: s');
});

test('nest: provider objects split over lines, useExisting aliases and provider array order', () => {
  // `{ provide: APP_GUARD, useClass: X }` written as the Nest docs do, one key per line; a multi-line useValue pipe.
  assert.equal(verdict(nest(({ endpoint }) => { endpoint.chain = [13, 1, 2, 3, 4, 5]; })), COMPLETE, 'multi-line APP_GUARD');
  assert.equal(verdict(nest(({ endpoint }) => { endpoint.chain = [1, 2, 3, 14, 4, 5]; })), COMPLETE, 'multi-line APP_PIPE useValue');
  // useExisting takes the aliased provider's scope, which may be Scope.REQUEST: unproven.
  assert.match(verdict(nest(({ endpoint }) => { endpoint.chain = [12, 1, 2, 3, 4, 5]; })),
    /checker: layer 1 PlainGuard: guard at module scope has no checked order/);
  // Two static providers of one array run in written order.
  assert.equal(verdict(nest(({ endpoint }) => { endpoint.chain = [15, 16, 1, 2, 3, 4, 5]; })), COMPLETE);
  assert.match(verdict(nest(({ endpoint }) => { endpoint.chain = [16, 15, 1, 2, 3, 4, 5]; })),
    /checker: layer 2 PlainGuard is written before layer 1 ProviderGuard/);
});

test('nest: argument pipes on parameters written on their own lines run last parameter first', () => {
  const text = ["@Controller('items')", 'export class Items {', '  @Post()', '  create(', '    @Body(PipeA) body: unknown,',
    '    @Query(PipeB) query: unknown,', '  ) {}', '}', 'class PipeA {}', 'class PipeB {}'].join('\n');
  const layers = [
    { file: 'main.ts', line: 5, kind: 'pipe', name: 'PipeA', scope: 'param', via: ['@Body body'], def: ['main.ts', 9] },
    { file: 'main.ts', line: 6, kind: 'pipe', name: 'PipeB', scope: 'param', via: ['@Query query'], def: ['main.ts', 10] }];
  const route = chain => project('nestjs', { 'main.ts': text }, layers, { id: 0, method: 'POST', path: '/items', rawPath: '/items',
    site: { file: 'main.ts', line: 3 }, handler: { file: 'main.ts', line: 4, name: 'Items.create' }, chain });
  assert.equal(verdict(route([1, 0])), COMPLETE);
  assert.match(verdict(route([0, 1])), /checker: layer 2 PipeB is a later parameter than layer 1 PipeA/);
});

test('nest: forRoutes paths are segment prefixes under the global prefix, objects carry a method, and every exclude() counts', () => {
  const text = ['consumer', '  .apply(Mw)', "  .exclude('/cats/profile')", "  .forRoutes('cats');", // 1-4
    "consumer.apply(Mw).forRoutes({ path: 'cats/stats', method: RequestMethod.GET });", // 5
    "consumer.apply(Mw).forRoutes('cats');", "app.setGlobalPrefix('api');", 'class Mw {}', // 6-8
    "@Controller('cats')", 'export class Cats {', "  @Get('profile')", '  profile() {}', "  @Get('stats')", '  stats() {}', '}', // 9-15
    "consumer.apply(Mw).forRoutes({ path: 'cats/stats', method: RequestMethod.POST });", // 16
    "@Controller('admin')", 'export class Admin {', "  @Get('cats-stats')", '  catsStats() {}', '}', // 17-21
    'consumer', '  .apply(Mw)', "  .forRoutes({ path: 'cats/stats', method: RequestMethod.GET });"].join('\n'); // 22-24
  const route = (line, via, path, site, handler) => project('nestjs', { 'main.ts': text },
    [{ file: 'main.ts', line, kind: 'middleware', name: 'Mw', scope: 'module', via, def: ['main.ts', 8] }],
    { id: 0, method: 'GET', path, rawPath: path, site: { file: 'main.ts', line: site }, handler: { file: 'main.ts', line: site + 1, name: handler },
      chain: [0] });
  assert.match(verdict(route(2, ["forRoutes 'cats' at main.ts:4"], '/cats/profile', 11, 'Cats.profile')),
    /checker: layer 1 Mw exclude\(\) matches \/cats\/profile/, 'exclude() on its own line');
  assert.equal(verdict(route(2, ["forRoutes 'cats' at main.ts:4"], '/cats/stats', 13, 'Cats.stats')), COMPLETE);
  assert.equal(verdict(route(5, ["forRoutes { path: 'cats/stats', method: RequestMethod.GET } at main.ts:5"], '/cats/stats', 13, 'Cats.stats')),
    COMPLETE, 'object target');
  assert.equal(verdict(route(23, ["forRoutes { path: 'cats/stats', method: RequestMethod.GET } at main.ts:24"], '/cats/stats', 13, 'Cats.stats')),
    COMPLETE, 'object target on its own line');
  assert.match(verdict(route(16, ["forRoutes { path: 'cats/stats', method: RequestMethod.POST } at main.ts:16"], '/cats/stats', 13, 'Cats.stats')),
    /does not serve GET/);
  assert.match(verdict(route(6, ["forRoutes 'cats' at main.ts:6"], '/admin/cats-stats', 19, 'Admin.catsStats')),
    /checker: layer 1 Mw forRoutes 'cats' does not cover \/admin\/cats-stats/);
  assert.equal(verdict(route(6, ["forRoutes 'cats' at main.ts:6", 'prefix "api" at main.ts:7'], '/api/cats/stats', 13, 'Cats.stats')), COMPLETE);
  assert.match(verdict(route(6, ["forRoutes 'cats' at main.ts:6"], '/api/cats/stats', 13, 'Cats.stats')), /does not cover/, 'no prefix recorded');
});

test('nest: an app.use mount is matched case-insensitively', () => {
  const text = ["app.use('/API', trace);", "@Controller('api/cats')", 'export class Cats {', '  @Get()', '  list() {}', '}', 'function trace() {}'].join('\n');
  const setup = project('nestjs', { 'main.ts': text },
    [{ file: 'main.ts', line: 1, kind: 'middleware', name: 'trace', scope: 'app', via: ["'/API'"], def: ['main.ts', 7] }],
    { id: 0, method: 'GET', path: '/api/cats', rawPath: '/api/cats', site: { file: 'main.ts', line: 4 }, handler: { file: 'main.ts', line: 5, name: 'Cats.list' }, chain: [0] });
  assert.equal(verdict(setup), COMPLETE);
  const outer = mount => project('nestjs', { 'main.ts': text.replace("app.use('/API', trace);", `server.use('${mount}', trace);`) },
    [{ file: 'main.ts', line: 1, kind: 'middleware', name: 'trace', scope: 'app', via: ['outer server', `server.use "${mount}"`], def: ['main.ts', 7] }],
    { id: 0, method: 'GET', path: '/api/cats', rawPath: '/api/cats', site: { file: 'main.ts', line: 4 }, handler: { file: 'main.ts', line: 5, name: 'Cats.list' }, chain: [0] });
  assert.equal(verdict(outer('/api')), COMPLETE, 'outer server mount');
  assert.match(verdict(outer('/admin')), /checker: layer 1 trace is mounted at \/admin, not over \/api\/cats/);
});

test('fastapi: security-scheme instances, sub-dependency order, split mounts, helpers, black-style decorators, lowercase methods', () => {
  const security = ['from fastapi.security import APIKeyHeader', 'api_key_header = APIKeyHeader(name="X-API-Key")', '@app.get("/reports")',
    'async def reports(api_key: str = Security(api_key_header)): pass', 'other_header = OtherHeader(name="x")'].join('\n');
  const instance = (name, def) => project('fastapi', { 'main.py': security },
    [{ file: 'main.py', line: 4, kind: 'dependency', name, call: '(name="X-API-Key")', scope: 'param', via: ['via reports.api_key'], def: ['main.py', def] }],
    { id: 0, method: 'GET', path: '/reports', rawPath: '/reports', site: { file: 'main.py', line: 3 }, handler: { file: 'main.py', line: 4, name: 'reports' }, chain: [0] });
  assert.equal(verdict(instance('APIKeyHeader', 2)), COMPLETE);
  assert.match(verdict(instance('OtherHeader', 5)), /checker: layer 1 OtherHeader not named at main.py:4/);

  const nested = ['@app.get("/me")', 'def me(user=Depends(get_current_user)): pass', 'def get_current_user(db=Depends(get_db)): pass',
    'def get_db(): pass'].join('\n');
  const sub = chain => project('fastapi', { 'main.py': nested }, [
    { file: 'main.py', line: 3, kind: 'dependency', name: 'get_db', scope: 'param', via: ['via me.user > get_current_user.db'], def: ['main.py', 4] },
    { file: 'main.py', line: 2, kind: 'dependency', name: 'get_current_user', scope: 'param', via: ['via me.user'], def: ['main.py', 3] }],
  { id: 0, method: 'GET', path: '/me', rawPath: '/me', site: { file: 'main.py', line: 1 }, handler: { file: 'main.py', line: 2, name: 'me' }, chain });
  assert.equal(verdict(sub([0, 1])), COMPLETE);
  assert.match(verdict(sub([1, 0])), /checker: layer 2 get_db is a parameter of layer 1 get_current_user, which runs first/);

  const mount = project('fastapi', { 'main.py': ['app = FastAPI()', 'app.mount(', '    "/static",', '    StaticFiles(directory="s"),', ')'].join('\n') }, [],
    { id: 0, method: '*', path: '/static/:path', rawPath: '/static/{path:path}', site: { file: 'main.py', line: 2 },
      handler: { file: 'main.py', line: 2, name: 'mount StaticFiles' }, chain: [] });
  assert.equal(verdict(mount, { request: 'GET /static/a.css' }), COMPLETE);

  const helpers = ['def setup_first(app):', '    app.add_middleware(First)', 'def setup_second(app):', '    app.add_middleware(Second)',
    'app = FastAPI()', 'setup_second(app)', 'setup_first(app)', '@app.get("/x")', 'def x(): pass', 'class First: pass', 'class Second: pass'].join('\n');
  assert.equal(verdict(project('fastapi', { 'main.py': helpers }, [
    { file: 'main.py', line: 2, kind: 'middleware', name: 'First', scope: 'app', via: ['add_middleware'], def: ['main.py', 10] },
    { file: 'main.py', line: 4, kind: 'middleware', name: 'Second', scope: 'app', via: ['add_middleware'], def: ['main.py', 11] }],
  { id: 0, method: 'GET', path: '/x', rawPath: '/x', site: { file: 'main.py', line: 8 }, handler: { file: 'main.py', line: 9, name: 'x' }, chain: [0, 1] })),
  COMPLETE, 'add_middleware in helpers: line order is not call order');

  const black = ['app = FastAPI()', '@app.middleware(', '    "http",', ')', 'async def timing(request, call_next): pass',
    '@app.api_route("/x", methods=["get"])', 'def x(): pass'].join('\n');
  assert.equal(verdict(project('fastapi', { 'main.py': black },
    [{ file: 'main.py', line: 2, kind: 'middleware', name: 'timing', scope: 'app', via: ['middleware("http")'], def: ['main.py', 5] }],
    { id: 0, method: 'GET', path: '/x', rawPath: '/x', site: { file: 'main.py', line: 6 }, handler: { file: 'main.py', line: 7, name: 'x' }, chain: [0] })),
  COMPLETE);
});

test('a pattern query is weighed against built-in and static routes it stands for', () => {
  const docs = project('fastapi', { 'main.py': ['app = FastAPI()', '@app.get("/{slug}")', 'def page(slug): pass'].join('\n') }, [],
    { id: 0, method: 'GET', path: '/:slug', rawPath: '/{slug}', site: { file: 'main.py', line: 2 }, handler: { file: 'main.py', line: 3, name: 'page' }, chain: [] },
    { builtins: [{ file: 'main.py', line: 1, rawPath: '/docs', methods: ['GET', 'HEAD'], reason: 'FastAPI built-in docs route may answer this path' }] });
  for (const request of ['GET /{slug}', 'GET /:slug', 'GET /docs']) {
    assert.equal(verdict(docs, { request }), '# partial: checker: FastAPI built-in docs route may answer this path (main.py:1)', request);
  }
  assert.equal(verdict(docs, { request: 'GET /about' }), COMPLETE);
  const staticFile = gin(({ extra }) => {
    extra.builtins = [{ file: 'main.go', line: 5, rawPath: '/api/items/7', methods: ['GET', 'HEAD'], reason: 'Gin StaticFile route may answer this path' }];
  });
  assert.match(verdict(staticFile, { request: 'GET /api/items/:id' }), /checker: Gin StaticFile route may answer/);
});

test('gin: Static("/docs") serves /docs/*filepath, not an exact /docs route', () => {
  const text = ['package main', 'func main() {', '\tr := gin.New()', '\tr.Static("/docs", "./docs")', '\tr.GET("/docs", Docs)', '\tr.GET("/:slug", Docs)', '}',
    'func Docs(c *gin.Context) {}'].join('\n');
  const route = (path, line) => project('gin', { 'main.go': text }, [],
    { id: 0, method: 'GET', path, rawPath: path, site: { file: 'main.go', line }, handler: { file: 'main.go', line: 8, name: 'Docs' }, chain: [] },
    { builtins: [{ file: 'main.go', line: 4, rawPath: '/docs/*filepath', methods: ['GET', 'HEAD'], reason: 'Gin Static route may answer this path' }] });
  assert.equal(verdict(route('/docs', 5), { request: 'GET /docs' }), COMPLETE);
  assert.match(verdict(route('/:slug', 6), { request: 'GET /docs' }), /checker: Gin Static route may answer this path/);
});

test('gin: Use calls in helper functions are ordered by where the helpers are called', () => {
  const text = ['package main', 'func main() {', '\tr := gin.New()', '\tsetupSecond(r)', '\tsetupFirst(r)', '\tr.GET("/x", Show)', '\tsetupLate(r)', '}', // 1-8
    'func setupFirst(r *gin.Engine) {', '\tr.Use(First)', '}', 'func setupSecond(r *gin.Engine) {', '\tr.Use(Second)', '}', // 9-14
    'func setupLate(r *gin.Engine) {', '\tr.Use(Late)', '}', // 15-17
    'func First(c *gin.Context) {}', 'func Second(c *gin.Context) {}', 'func Show(c *gin.Context) {}', 'func Late(c *gin.Context) {}'].join('\n'); // 18-21
  const layers = [
    { file: 'main.go', line: 13, kind: 'engine-middleware', name: 'Second', scope: 'app', via: ['r.Use'], def: ['main.go', 19] },
    { file: 'main.go', line: 10, kind: 'engine-middleware', name: 'First', scope: 'app', via: ['r.Use'], def: ['main.go', 18] },
    { file: 'main.go', line: 16, kind: 'engine-middleware', name: 'Late', scope: 'app', via: ['r.Use'], def: ['main.go', 21] }];
  const route = chain => project('gin', { 'main.go': text }, layers, { id: 0, method: 'GET', path: '/x', rawPath: '/x',
    site: { file: 'main.go', line: 6 }, handler: { file: 'main.go', line: 20, name: 'Show' }, chain });
  assert.equal(verdict(route([0, 1])), COMPLETE);
  assert.match(verdict(route([1, 0])), /checker: layer 2 Second is registered before layer 1 First/);
  assert.match(verdict(route([0, 1, 2])), /checker: layer 3 Late at main.go:16 is registered after the route \(main.go:6\)/);
});

test('a pattern query is weighed against every indexed route that may take one of its requests', () => {
  const route = (framework, file, text, endpoint, others, extra = {}) => {
    const built = project(framework, { [file]: text.join('\n') }, [], endpoint, extra);
    built.index.endpoints.push(...others);
    return built;
  };
  // Nest: `@Controller('Users') @Get('profile')` registered first takes `GET /users/profile` (Express is case-insensitive),
  // and `:tenant/settings` takes `/api/admin/settings` from `admin/:page`.
  const nestText = ["@Controller('Users')", 'class Legacy {', "  @Get('profile')", '  legacy() {}', '}',
    "@Controller('api')", 'class Api {', "  @Get(':tenant/settings')", '  tenant() {}', "  @Get('admin/:page')", '  admin() {}', '}'];
  const nestRoute = (id, path, line, name) => ({ id, method: 'GET', path, rawPath: path, site: { file: 'main.ts', line }, handler: { file: 'main.ts', line: line + 1, name }, chain: [] });
  const crossing = others => route('nestjs', 'main.ts', nestText, nestRoute(5, '/api/admin/:page', 10, 'Api.admin'), others);
  assert.match(verdict(crossing([nestRoute(1, '/api/:tenant/settings', 8, 'Api.tenant')]), { request: 'GET /api/admin/:page' }),
    /checker: request is taken first by GET \/api\/:tenant\/settings/);
  assert.equal(verdict(crossing([nestRoute(6, '/api/:tenant/settings', 8, 'Api.tenant')]), { request: 'GET /api/admin/:page' }), COMPLETE);
  assert.equal(verdict(crossing([nestRoute(1, '/api/:tenant/settings', 8, 'Api.tenant')]), { request: 'GET /api/admin/7' }), COMPLETE);
  const cased = route('nestjs', 'main.ts', [...nestText, "@Controller('users')", 'class Users {', "  @Get(':id')", '  one() {}', '}'],
    nestRoute(5, '/users/:id', 15, 'Users.one'), [nestRoute(1, '/Users/profile', 3, 'Legacy.legacy')]);
  assert.match(verdict(cased, { request: 'GET /users/:id' }), /checker: request is taken first by GET \/Users\/profile/);
  assert.equal(verdict(cased, { request: 'GET /users/7' }), COMPLETE);
  // FastAPI: `/{tenant}/settings` first takes `/admin/settings`; a mount first takes every path under its prefix.
  const fastText = ['app.mount("/static", files)', '@app.get("/{tenant}/settings")', 'def tenant(tenant): pass', '@app.get("/admin/{page}")',
    'def admin(page): pass', '@app.get("/{section}/{group}/{item}")', 'def item(section, group, item): pass'];
  const fastRoute = (id, path, rawPath, line, name) => ({ id, method: 'GET', path, rawPath, site: { file: 'main.py', line }, handler: { file: 'main.py', line: line + 1, name }, chain: [] });
  assert.match(verdict(route('fastapi', 'main.py', fastText, fastRoute(5, '/admin/:page', '/admin/{page}', 4, 'admin'),
    [fastRoute(1, '/:tenant/settings', '/{tenant}/settings', 2, 'tenant')]), { request: 'GET /admin/{page}' }), /checker: request is taken first by GET \/:tenant\/settings/);
  const mount = { id: 0, method: '*', path: '/static/:path', rawPath: '/static/{path:path}', site: { file: 'main.py', line: 1 }, handler: { file: 'main.py', line: 1, name: 'mount files' }, chain: [] };
  assert.match(verdict(route('fastapi', 'main.py', fastText, fastRoute(5, '/:section/:group/:item', '/{section}/{group}/{item}', 6, 'item'), [mount]),
    { request: 'GET /{section}/{group}/{item}' }), /checker: request is taken first by \* \/static\/:path/);
  // Gin: a literal sibling wins over the parameter; a `*filepath` query is a pattern query too.
  const ginText = ['package main', 'func main() {', '\tr := gin.New()', '\tr.GET("/users/me", Me)', '\tr.GET("/users/:id", Show)', '\tr.GET("/files/*filepath", Serve)', '}',
    'func Me(c *gin.Context) {}', 'func Show(c *gin.Context) {}', 'func Serve(c *gin.Context) {}'];
  const ginRoute = (id, path, line, handlerLine, name) => ({ id, method: 'GET', path, rawPath: path, site: { file: 'main.go', line }, handler: { file: 'main.go', line: handlerLine, name }, chain: [] });
  const show = route('gin', 'main.go', ginText, ginRoute(1, '/users/:id', 5, 9, 'Show'), [ginRoute(0, '/users/me', 4, 8, 'Me')]);
  assert.match(verdict(show, { request: 'GET /users/:id' }), /checker: request is taken first by GET \/users\/me/);
  assert.equal(verdict(show, { request: 'GET /users/7' }), COMPLETE);
  const serve = route('gin', 'main.go', ginText, ginRoute(2, '/files/*filepath', 6, 10, 'Serve'), [],
    { builtins: [{ file: 'main.go', line: 3, rawPath: '/files/public/*filepath', methods: ['GET', 'HEAD'], reason: 'Gin Static route may answer this path' }] });
  assert.match(verdict(serve, { request: 'GET /files/*filepath' }), /checker: Gin Static route may answer this path/);
});

test('nest: forRoutes const objects, parameter routes, the asked method, and method-scoped exclude()', () => {
  const text = ['class Mw {}', // 1
    "const catsGet = { path: 'cats', method: RequestMethod.GET };", // 2
    "consumer.apply(Mw).forRoutes(catsGet);", // 3
    "consumer.apply(Mw).forRoutes({ path: 'users/:id', method: RequestMethod.GET });", // 4
    "consumer.apply(Mw).forRoutes({ path: 'cats', method: RequestMethod.HEAD });", // 5
    "consumer.apply(Mw).exclude({ path: 'cats', method: RequestMethod.POST }).forRoutes('cats');", // 6
    "consumer.apply(Mw).exclude({ path: 'cats', method: RequestMethod.GET }).forRoutes('cats');", // 7
    "consumer.apply(Mw).forRoutes(catsPost);", // 8
    "const catsPost = { path: 'cats', method: RequestMethod.POST };", // 9
    "@Controller('cats')", 'export class Cats {', '  @Get()', '  list() {}', '}', // 10-14
    "@Controller('users')", 'export class Users {', "  @Get(':id')", '  one() {}', "  @Get(':id/posts')", '  posts() {}', "  @Get('me')", '  me() {}', '}'].join('\n'); // 15-23
  const route = (line, routes, path, site, handler) => project('nestjs', { 'main.ts': text },
    [{ file: 'main.ts', line, kind: 'middleware', name: 'Mw', scope: 'module', via: [`forRoutes ${routes} at main.ts:${line}`], def: ['main.ts', 1] }],
    { id: 0, method: 'GET', path, rawPath: path, site: { file: 'main.ts', line: site }, handler: { file: 'main.ts', line: site + 1, name: handler }, chain: [0] });
  const cats = (line, routes) => route(line, routes, '/cats', 12, 'Cats.list');
  assert.equal(verdict(cats(3, 'catsGet')), COMPLETE, 'const object target');
  assert.match(verdict(cats(8, 'catsPost')), /checker: layer 1 Mw forRoutes catsPost does not serve GET/);
  const users = "{ path: 'users/:id', method: RequestMethod.GET }";
  assert.equal(verdict(route(4, users, '/users/:id', 17, 'Users.one'), { request: 'GET /users/42' }), COMPLETE, 'parameter route');
  assert.equal(verdict(route(4, users, '/users/me', 21, 'Users.me')), COMPLETE, 'a parameter segment takes a literal one');
  assert.match(verdict(route(4, users, '/users/:id/posts', 19, 'Users.posts')), /does not cover \/users\/:id\/posts/);
  const head = "{ path: 'cats', method: RequestMethod.HEAD }";
  assert.equal(verdict(cats(5, head), { request: 'HEAD /cats' }), COMPLETE, 'HEAD middleware on a HEAD request to a GET route');
  assert.match(verdict(cats(5, head), { request: 'GET /cats' }), /checker: layer 1 Mw forRoutes .* does not serve GET/);
  assert.equal(verdict(cats(6, "'cats'")), COMPLETE, 'a POST exclusion leaves GET');
  assert.match(verdict(cats(6, "'cats'"), { request: 'POST /cats' }), /route method GET does not serve POST|exclude\(\) matches/);
  assert.match(verdict(cats(7, "'cats'")), /checker: layer 1 Mw exclude\(\) matches cats/);
  assert.match(verdict(cats(7, "'cats'"), { request: 'HEAD /cats' }), /checker: layer 1 Mw exclude\(\) matches cats/, 'a GET exclusion may cover HEAD');
});

test('nest: @Injectable(options) is read where the options are declared', () => {
  const text = ["const reqScope = { scope: Scope.REQUEST };", // 1
    '@Injectable(reqScope)', 'class ReqGuard {}', // 2-3
    '@Injectable(unknownOptions)', 'class OtherGuard {}', // 4-5
    '@Injectable()', 'class PlainGuard {}', // 6-7
    'const providers = [', '  { provide: APP_GUARD, useClass: ReqGuard },', '  { provide: APP_GUARD, useClass: PlainGuard },', // 8-10
    '  { provide: APP_GUARD, useClass: OtherGuard },', '];', // 11-12
    "@Controller('items')", 'export class Items {', '  @Get()', '  list() {}', '}'].join('\n'); // 13-17
  const layers = [
    { file: 'main.ts', line: 9, kind: 'guard', name: 'ReqGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 2] },
    { file: 'main.ts', line: 10, kind: 'guard', name: 'PlainGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 6] },
    { file: 'main.ts', line: 11, kind: 'guard', name: 'OtherGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 4] }];
  const route = chain => project('nestjs', { 'main.ts': text }, layers,
    { id: 0, method: 'GET', path: '/items', rawPath: '/items', site: { file: 'main.ts', line: 15 }, handler: { file: 'main.ts', line: 16, name: 'Items.list' }, chain });
  assert.equal(verdict(route([1, 0])), COMPLETE, 'the request-scoped guard runs after the static one');
  assert.match(verdict(route([0, 1])), /checker: layer 2 PlainGuard \(guard, module\) runs before layer 1/, 'written order is not run order');
  assert.match(verdict(route([2])), /checker: layer 1 OtherGuard: guard at module scope has no checked order/);
});

test('nest: a comment that mentions a class is not the handler class', () => {
  const text = ["@Controller('items')", 'export class Items {', '  // replaces the old class LegacyItems', '  @Get()', '  list() {}', '}'].join('\n');
  const route = name => project('nestjs', { 'main.ts': text }, [],
    { id: 0, method: 'GET', path: '/items', rawPath: '/items', site: { file: 'main.ts', line: 4 }, handler: { file: 'main.ts', line: 5, name }, chain: [] });
  assert.equal(verdict(route('Items.list')), COMPLETE);
  assert.match(verdict(route('LegacyItems.list')), /is not a method of class LegacyItems/);
});

test('nest: rows from a composite decorator are named, registered and ordered in its declaration', () => {
  const decorators = ['export function Auth() {', '  return applyDecorators(UseGuards(JwtGuard, RolesGuard));', '}', // 1-3
    'export const UUIDParam = (name: string) => Param(name, new ParseUUIDPipe());', // 4
    'export function Plain() {', '  return applyDecorators(SetMetadata("k", JwtGuard));', '}'].join('\n'); // 5-7
  const text = ["@Controller('orders')", 'export class Orders {', '  @Get()', '  @Auth()', '  list() {}', // 1-5
    "  @Get(':id')", "  one(@UUIDParam('id') id: string) {}", '  @Get("x")', '  @Plain()', '  x() {}', '}', // 6-11
    'class JwtGuard {}', 'class RolesGuard {}'].join('\n'); // 12-13
  const guards = [
    { file: 'main.ts', line: 4, kind: 'guard', name: 'JwtGuard', scope: 'method', via: ['@UseGuards', 'via @Auth'], def: ['main.ts', 12] },
    { file: 'main.ts', line: 4, kind: 'guard', name: 'RolesGuard', scope: 'method', via: ['@UseGuards', 'via @Auth'], def: ['main.ts', 13] }];
  const files = { 'main.ts': text, 'auth.decorator.ts': decorators };
  const orders = chain => project('nestjs', files, guards,
    { id: 0, method: 'GET', path: '/orders', rawPath: '/orders', site: { file: 'main.ts', line: 3 }, handler: { file: 'main.ts', line: 5, name: 'Orders.list' }, chain });
  assert.equal(verdict(orders([0, 1])), COMPLETE);
  assert.match(verdict(orders([1, 0])), /checker: layer 2 JwtGuard is written before layer 1 RolesGuard/);
  const plain = project('nestjs', files, [{ ...guards[0], line: 9, via: ['@UseGuards', 'via @Plain'] }],
    { id: 0, method: 'GET', path: '/orders/x', rawPath: '/orders/x', site: { file: 'main.ts', line: 8 }, handler: { file: 'main.ts', line: 10, name: 'Orders.x' }, chain: [0] });
  assert.match(verdict(plain), /checker: layer 1 JwtGuard not registered as guard/, 'the composite does not apply UseGuards');
  const twice = project('nestjs', { ...files, 'other.ts': 'export function Auth() { return applyDecorators(); }' }, guards,
    { id: 0, method: 'GET', path: '/orders', rawPath: '/orders', site: { file: 'main.ts', line: 3 }, handler: { file: 'main.ts', line: 5, name: 'Orders.list' }, chain: [0, 1] });
  assert.match(verdict(twice), /checker: layer 1 JwtGuard not named at main.ts:4/, 'two declarations: not proven');
  const pipe = project('nestjs', files,
    [{ file: 'main.ts', line: 7, kind: 'pipe', name: 'ParseUUIDPipe', call: '(new)', scope: 'param', via: ['@UUIDParam id', 'via @Param', 'library @nestjs/common'] }],
    { id: 0, method: 'GET', path: '/orders/:id', rawPath: '/orders/:id', site: { file: 'main.ts', line: 6 }, handler: { file: 'main.ts', line: 7, name: 'Orders.one' }, chain: [0] });
  assert.equal(verdict(pipe, { request: 'GET /orders/1' }), COMPLETE, 'parameter decorator factory');
});

test('gin and fastapi: a variable assigned once from the row name stands for it', () => {
  const go = ['package main', 'func AuthInit() gin.HandlerFunc { return nil }', 'func Users(c *gin.Context) {}', 'func main() {', // 1-4
    '\tr := gin.New()', '\tauthMiddleware := AuthInit()', '\tv1 := r.Group("/api/v1").Use(authMiddleware)', '\tv1.GET("/users", Users)', // 5-8
    '\tother := AuthInit()', '\tother = Wrap(other)', '\tv2 := r.Group("/api/v2").Use(other)', '\tv2.GET("/users", Users)', '}', // 9-13
    'func register(r *gin.Engine, authMiddleware gin.HandlerFunc) {', '\tv3 := r.Group("/api/v3").Use(authMiddleware)', '\tv3.GET("/users", Users)', '}'].join('\n'); // 14-17
  const gin = (line, site, path) => project('gin', { 'main.go': go },
    [{ file: 'main.go', line, kind: 'group-middleware', name: 'AuthInit', call: '()', scope: 'group', via: [`r.Group("${path}").Use`], def: ['main.go', 2] }],
    { id: 0, method: 'GET', path: `${path}/users`, rawPath: `${path}/users`, site: { file: 'main.go', line: site }, handler: { file: 'main.go', line: 3, name: 'Users' }, chain: [0] });
  assert.equal(verdict(gin(7, 8, '/api/v1')), COMPLETE);
  assert.match(verdict(gin(11, 12, '/api/v2')), /checker: layer 1 AuthInit not named at main.go:11/, 'reassigned: not proven');
  assert.match(verdict(gin(15, 16, '/api/v3')), /checker: layer 1 AuthInit not named at main.go:15/, 'a parameter of the same name is another variable');
  const py = ['class RoleChecker:', '    def __call__(self): return True', 'require_admin = RoleChecker()', 'other = RoleChecker()', 'other = wrap(other)', // 1-5
    '@app.get("/admin", dependencies=[Depends(require_admin)])', 'def admin(): pass', '@app.get("/other", dependencies=[Depends(other)])', 'def other_route(): pass'].join('\n'); // 6-9
  const fast = (site, handler) => project('fastapi', { 'main.py': py },
    [{ file: 'main.py', line: site, kind: 'dependency', name: 'RoleChecker', call: '()', scope: 'route', via: ['via route dependencies'], def: ['main.py', 1] }],
    { id: 0, method: 'GET', path: site === 6 ? '/admin' : '/other', rawPath: site === 6 ? '/admin' : '/other', site: { file: 'main.py', line: site }, handler: { file: 'main.py', line: site + 1, name: handler }, chain: [0] });
  assert.equal(verdict(fast(6, 'admin')), COMPLETE);
  assert.match(verdict(fast(8, 'other_route')), /checker: layer 1 RoleChecker not named at main.py:8/);
});

test('fastapi: route_class_override, an inherited get_route_handler, add_route and @app.middleware(middleware_type="http")', () => {
  const text = ['class BaseRoute(APIRoute):', '    def get_route_handler(self):', '        pass', 'class TimedRoute(BaseRoute):', '    pass', // 1-5
    'class Unrelated(APIRoute):', '    pass', 'router = APIRouter(route_class=TimedRoute)', '@router.get("/ping")', 'def ping(): pass', // 6-10
    '@router.get("/override", route_class_override=BaseRoute)', 'def override(): pass', 'other = APIRouter(route_class=Unrelated)', // 11-13
    '@other.get("/x")', 'def x(): pass', 'def raw(): pass', 'router.add_route("/raw", raw, methods=["GET"])', // 14-17
    '@app.middleware(middleware_type="http")  # timing', 'async def auth(request, call_next): pass'].join('\n'); // 18-19
  const route = (layers, path, site, handler) => project('fastapi', { 'main.py': text }, layers,
    { id: 0, method: 'GET', path, rawPath: path, site: { file: 'main.py', line: site }, handler: { file: 'main.py', line: handler[1], name: handler[0] }, chain: layers.map((_, id) => id) });
  const routeClass = (line, scope, via) => ({ file: 'main.py', line, kind: 'route-middleware', name: 'BaseRoute', scope, via: [via, 'get_route_handler'], def: ['main.py', 2] });
  assert.equal(verdict(route([routeClass(8, 'router', 'route_class=TimedRoute')], '/ping', 9, ['ping', 10])), COMPLETE, 'inherited get_route_handler');
  assert.match(verdict(route([routeClass(13, 'router', 'route_class=Unrelated')], '/x', 14, ['x', 15])), /checker: layer 1 BaseRoute not named at main.py:13/);
  assert.equal(verdict(route([routeClass(11, 'route', 'route_class_override=BaseRoute')], '/override', 11, ['override', 12])), COMPLETE, 'route_class_override');
  assert.equal(verdict(route([], '/raw', 17, ['raw', 16])), COMPLETE, 'add_route');
  assert.equal(verdict(route([{ file: 'main.py', line: 18, kind: 'middleware', name: 'auth', scope: 'app', via: ['middleware("http")', 'BaseHTTPMiddleware'], def: ['main.py', 19] }],
    '/ping', 9, ['ping', 10])), COMPLETE, 'middleware_type= keyword and a trailing comment');
});

test('nest: apply(...stack) reads the declared array in place, in its order', () => {
  const text = ['class First {}', 'class Second {}', 'const stack = [First, Second];', "consumer.apply(...stack).forRoutes('cats');", // 1-4
    "consumer.apply(...other).forRoutes('cats');", 'let other = [First];', 'other = [Second, First];', // 5-7
    "@Controller('cats')", 'export class Cats {', '  @Get()', '  list() {}', '}'].join('\n'); // 8-12
  const row = (name, line, def) => ({ file: 'main.ts', line, kind: 'middleware', name, scope: 'module', via: [`forRoutes 'cats' at main.ts:${line}`], def: ['main.ts', def] });
  const route = (layers, chain) => project('nestjs', { 'main.ts': text }, layers,
    { id: 0, method: 'GET', path: '/cats', rawPath: '/cats', site: { file: 'main.ts', line: 10 }, handler: { file: 'main.ts', line: 11, name: 'Cats.list' }, chain });
  const stack = [row('First', 4, 1), row('Second', 4, 2)];
  assert.equal(verdict(route(stack, [0, 1])), COMPLETE);
  assert.match(verdict(route(stack, [1, 0])), /checker: layer 2 First is written before layer 1 Second/);
  const mixed = text.replace("consumer.apply(...stack).forRoutes('cats');", "consumer.apply(Third, ...stack).forRoutes('cats');") + '\nclass Third {}';
  const third = (chain) => project('nestjs', { 'main.ts': mixed }, [row('Third', 4, 13), ...stack],
    { id: 0, method: 'GET', path: '/cats', rawPath: '/cats', site: { file: 'main.ts', line: 10 }, handler: { file: 'main.ts', line: 11, name: 'Cats.list' }, chain });
  assert.equal(verdict(third([0, 1, 2])), COMPLETE, 'a named row before the spread');
  assert.match(verdict(third([1, 0, 2])), /checker: layer 2 Third is written before layer 1 First/);
  assert.match(verdict(route([row('First', 5, 1)], [0])), /checker: layer 1 First not named at main.ts:5/, 'a let may be reassigned');
});

test('fastapi: a route class that subclasses another runs outside it', () => {
  const text = ['class Timed(APIRoute):', '    def get_route_handler(self):', '        pass', 'class Audited(Timed):', // 1-4
    '    def get_route_handler(self):', '        pass', 'router = APIRouter(route_class=Audited)', '@router.get("/x")', 'def x(): pass'].join('\n'); // 5-9
  const row = (name, def) => ({ file: 'main.py', line: 7, kind: 'route-middleware', name, scope: 'router', via: ['route_class=Audited', 'get_route_handler'], def: ['main.py', def] });
  const route = chain => project('fastapi', { 'main.py': text }, [row('Audited', 5), row('Timed', 2)],
    { id: 0, method: 'GET', path: '/x', rawPath: '/x', site: { file: 'main.py', line: 8 }, handler: { file: 'main.py', line: 9, name: 'x' }, chain });
  assert.equal(verdict(route([0, 1])), COMPLETE);
  assert.match(verdict(route([1, 0])), /checker: layer 2 Audited subclasses \(runs outside\) layer 1 Timed/);
});

test('nest: a composite proves rows only from a declarative body, and decorator lines apply bottom-up', () => {
  const decorators = ['export function Branch(on: boolean) {', '  return on ? applyDecorators(UseGuards(JwtGuard)) : applyDecorators();', '}', // 1-3
    'export function ByHand() {', '  return (target: any, key?: string, descriptor?: any) => { UseGuards(JwtGuard)(target, key, descriptor); };', '}', // 4-6
    'export const Cached = () => UseGuards(JwtGuard);'].join('\n'); // 7
  const text = ["@Controller('orders')", 'export class Orders {', '  @Get()', '  @Branch(true)', '  @ByHand()', '  @Cached()', '  @UseGuards(RolesGuard)', '  list() {}', '}', // 1-9
    'class JwtGuard {}', 'class RolesGuard {}'].join('\n'); // 10-11
  const files = { 'main.ts': text, 'decorators.ts': decorators };
  const row = (name, line, via) => ({ file: 'main.ts', line, kind: 'guard', name, scope: 'method', via: ['@UseGuards', ...via], def: ['main.ts', name === 'JwtGuard' ? 10 : 11] });
  const route = (layers, chain) => project('nestjs', files, layers,
    { id: 0, method: 'GET', path: '/orders', rawPath: '/orders', site: { file: 'main.ts', line: 3 }, handler: { file: 'main.ts', line: 8, name: 'Orders.list' }, chain });
  assert.match(verdict(route([row('JwtGuard', 4, ['via @Branch'])], [0])), /checker: layer 1 JwtGuard not named at main.ts:4/, 'ternary');
  assert.match(verdict(route([row('JwtGuard', 5, ['via @ByHand'])], [0])), /checker: layer 1 JwtGuard not named at main.ts:5/, 'applied by hand');
  const lines = [row('RolesGuard', 7, []), row('JwtGuard', 6, ['via @Cached'])];
  assert.equal(verdict(route(lines, [0, 1])), COMPLETE, 'the lower decorator runs first');
  assert.match(verdict(route(lines, [1, 0])), /checker: layer 2 RolesGuard is decorated below \(applied first, runs before\) layer 1 JwtGuard/);
});

test('nest: an APP_GUARD that injects only Reflector stays static', () => {
  const text = ['@Injectable()', 'class RolesGuard {', '  constructor(private reflector: Reflector) {}', '}', // 1-4
    '@Injectable()', 'class TenantGuard {', '  constructor(private reflector: Reflector, private tenants: TenantService) {}', '}', // 5-8
    'const providers = [', '  { provide: APP_GUARD, useClass: RolesGuard },', '  { provide: APP_GUARD, useClass: TenantGuard },', '];', // 9-12
    "@Controller('items')", 'export class Items {', '  @Get()', '  list() {}', '}'].join('\n'); // 13-17
  const layers = [
    { file: 'main.ts', line: 10, kind: 'guard', name: 'RolesGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 1] },
    { file: 'main.ts', line: 11, kind: 'guard', name: 'TenantGuard', scope: 'module', via: ['APP_GUARD'], def: ['main.ts', 5] }];
  const route = chain => project('nestjs', { 'main.ts': text }, layers,
    { id: 0, method: 'GET', path: '/items', rawPath: '/items', site: { file: 'main.ts', line: 15 }, handler: { file: 'main.ts', line: 16, name: 'Items.list' }, chain });
  assert.equal(verdict(route([0])), COMPLETE);
  assert.equal(verdict(route([0, 1])), COMPLETE, 'TenantGuard runs after RolesGuard at either scope');
  assert.match(verdict(route([1, 0])), /checker: layer 2 RolesGuard \(guard, module\) may run before layer 1 \(provider scope not proven\)/);
});

test('fastapi: a callable instance dependency solves its own parameters first', () => {
  const text = ['class RoleChecker:', '    def __call__(self, db=Depends(get_db)):', '        return True', 'require_admin = RoleChecker()', // 1-4
    '@app.get("/admin")', 'def admin(ok=Depends(require_admin)): pass', 'def get_db(): pass'].join('\n'); // 5-7
  const layers = [
    { file: 'main.py', line: 6, kind: 'dependency', name: 'RoleChecker', call: '()', scope: 'param', via: ['via admin.ok'], def: ['main.py', 4] },
    { file: 'main.py', line: 2, kind: 'dependency', name: 'get_db', scope: 'param', via: ['via admin.ok > RoleChecker.__call__.db'], def: ['main.py', 7] }];
  const route = chain => project('fastapi', { 'main.py': text }, layers,
    { id: 0, method: 'GET', path: '/admin', rawPath: '/admin', site: { file: 'main.py', line: 5 }, handler: { file: 'main.py', line: 6, name: 'admin' }, chain });
  assert.equal(verdict(route([1, 0])), COMPLETE);
  assert.match(verdict(route([0, 1])), /checker: layer 2 get_db is a parameter of layer 1 RoleChecker, which runs first/);
});
