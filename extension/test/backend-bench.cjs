const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const cwd = path.resolve(process.argv[2]);
const output = path.resolve(process.argv[3]);
const cli = path.resolve(__dirname, '../../neorion/dist/neorion.cjs');
const cases = [
  ['GET /api/user', ['middleware cors', 'middleware AuthMiddleware', 'UserController.findMe']],
  ['POST /api/users', ['middleware cors', 'pipe ValidationPipe', 'UserController.create']],
  ['POST /api/profiles/:username/follow', ['middleware cors', 'middleware AuthMiddleware', 'ProfileController.follow']],
  ['GET /api/profiles/:username', ['middleware cors', 'ProfileController.getProfile']],
  ['PUT /api/articles/:slug', ['middleware cors', 'middleware AuthMiddleware', 'ArticleController.update']]
];

const results = cases.map(([target, expected], index) => {
  const run = spawnSync(process.execPath, [cli, 'query', 'wrappers', target], { cwd, encoding: 'utf8' });
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, `H${index + 1}.txt`), run.stdout ?? '');
  const lines = (run.stdout ?? '').split(/\r?\n/);
  const observed = lines.flatMap(line => {
    const layer = /^\d+ \S+:\d+ (\S+) ([^\s(]+)/.exec(line);
    const handler = /^handler \S+:\d+ (\S+)/.exec(line);
    return layer ? [layer[1] + ' ' + layer[2]] : handler ? [handler[1]] : [];
  });
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const ordered = lines.filter(line => /^\d+ /.test(line)).every((line, i) => line.startsWith(i + 1 + ' '));
  const score = run.status !== 0 ? 0 :
    ordered && equal(observed, expected) ? 2 :
    equal([...observed].sort(), [...expected].sort()) ||
      ordered && equal(observed, expected.slice(1)) ? 1 : 0;
  return { handler: `H${index + 1}`, target, observed, score, ordered, exit: run.status };
});
const result = { total: results.reduce((sum, item) => sum + item.score, 0), results };
fs.writeFileSync(path.join(output, 'score.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
