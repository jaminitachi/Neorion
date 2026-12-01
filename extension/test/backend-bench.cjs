const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const cwd = path.resolve(process.argv[2]);
const output = path.resolve(process.argv[3]);
const cli = path.resolve(__dirname, '../../neorion/dist/neorion.cjs');
const nest = [
  ['GET /api/user', ['middleware cors', 'middleware AuthMiddleware', 'UserController.findMe']],
  ['POST /api/users', ['middleware cors', 'pipe ValidationPipe', 'UserController.create']],
  ['POST /api/profiles/:username/follow', ['middleware cors', 'middleware AuthMiddleware', 'ProfileController.follow']],
  ['GET /api/profiles/:username', ['middleware cors', 'ProfileController.getProfile']],
  ['PUT /api/articles/:slug', ['middleware cors', 'middleware AuthMiddleware', 'ArticleController.update']]
];

const fastapi = [
  ['POST /api/users', ['middleware CORSMiddleware', 'register']],
  ['GET /api/articles/{slug}', ['middleware CORSMiddleware', '_get_current_user_optional', 'retrieve_article_by_slug']],
  ['PUT /api/articles/{slug}', ['middleware CORSMiddleware', '_get_current_user_optional', '_get_current_user',
    'check_article_modification_permissions', 'update_article_by_slug']],
  ['GET /api/profiles/{username}', ['middleware CORSMiddleware', '_get_current_user_optional', 'retrieve_profile_by_username']],
  ['GET /api/user', ['middleware CORSMiddleware', '_get_current_user', 'retrieve_current_user']]
];
const gin = [
  ['POST /api/users', ['users.UsersRegistration']],
  ['GET /api/articles/:slug', ['users.AuthMiddleware(false)', 'articles.ArticleRetrieve']],
  ['PUT /api/articles/:slug', ['users.AuthMiddleware(false)', 'users.AuthMiddleware(true)', 'articles.ArticleUpdate']],
  ['GET /api/profiles/:username', ['users.AuthMiddleware(false)', 'users.ProfileRetrieve']],
  ['GET /api/user', ['users.AuthMiddleware(false)', 'users.AuthMiddleware(true)', 'users.UserRetrieve']]
].map(([path, chain]) => [path, ['gin.Logger', 'gin.Recovery', ...chain]]);

const framework = process.argv[4] ?? 'nestjs';
const cases = new Map([['nestjs', nest], ['fastapi', fastapi], ['gin', gin]]).get(framework);
if (!cases) throw new Error(`Unsupported benchmark: ${framework}`);

const results = cases.map(([target, expected], index) => {
  const run = spawnSync(process.execPath, [cli, 'query', 'wrappers', target], { cwd, encoding: 'utf8' });
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, `H${index + 1}.txt`), run.stdout ?? '');
  const lines = (run.stdout ?? '').split(/\r?\n/);
  const observed = lines.flatMap(line => {
    const layer = /^\d+ \S+:\d+ (\S+) ([^\s(]+)/.exec(line);
    const handler = /^handler \S+:\d+ (\S+)/.exec(line);
    if (handler) return [handler[1]];
    if (!layer) return [];
    if (framework === 'gin') return [/^\d+ \S+:\d+ \S+ (.+?) \[/.exec(line)?.[1] ?? line];
    if (framework === 'nestjs' || layer[1] === 'middleware') return [layer[1] + ' ' + layer[2]];
    const returned = / -> (_get_current_user(?:_optional)?) \[/.exec(line)?.[1];
    if (returned) return [returned];
    if (['get_current_user_authorizer', '_get_current_user_optional', '_get_current_user',
      'check_article_modification_permissions'].includes(layer[2])) return [layer[2]];
    return [];
  });
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const ordered = lines.filter(line => /^\d+ /.test(line)).every((line, i) => line.startsWith(i + 1 + ' '));
  // Gin allows a point for the right auth inventory in the wrong order, or
  // for an ordered chain with one or both engine defaults absent.
  const withoutMissingDefaults = [...expected.slice(0, 2).filter(name => observed.includes(name)), ...expected.slice(2)];
  const onePoint = framework === 'gin' ?
    observed.at(-1) === expected.at(-1) && equal([...observed].sort(), withoutMissingDefaults.sort()) :
    equal([...observed].sort(), [...expected].sort()) || ordered && equal(observed, expected.slice(1));
  const score = run.status !== 0 ? 0 :
    ordered && equal(observed, expected) ? 2 :
    onePoint ? 1 : 0;
  return { handler: `H${index + 1}`, target, observed, score, ordered, exit: run.status };
});
const result = { total: results.reduce((sum, item) => sum + item.score, 0), results };
fs.writeFileSync(path.join(output, 'score.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
