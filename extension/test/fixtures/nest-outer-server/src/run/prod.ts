import path from 'path';
import cors from 'cors';
import express from 'express';
import Core from '~/Core';
import { staticCompression, staticOptions } from '~/helpers/staticAssets';
import { getBasePath, stripPrefixMiddleware } from '~/helpers/basePath';

// Production entry: the bundler packs this file into docker/main.js.
// The outer server serves the UI shell and mounts the API once it is ready.

const server = express();
server.use(stripPrefixMiddleware());
server.use(cors());
const uiPath = path.join(__dirname, 'ui');
const servesRawShell = getBasePath() === '/';
if (!servesRawShell) {
  process.env.UI_DIST_PATH = process.env.UI_DIST_PATH ?? uiPath;
}
const uiStatic = express.static(uiPath, {
  ...staticOptions,
  index: servesRawShell ? 'index.html' : false,
});

// UI shell under the dashboard path.
server.use(
  process.env.DASHBOARD_URL ?? '/',
  staticCompression(),
  (req, res, next) => {
    if (!servesRawShell && req.path.endsWith('.html')) return next();
    return uiStatic(req, res, next);
  },
);
server.set('view engine', 'ejs');

(async () => {
  const httpServer = server.listen(process.env.PORT || 8080, async () => {
    server.use(await Core.init({}, httpServer, server));
  });
})().catch((e) => console.log(e));
