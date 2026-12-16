import cors from 'cors';
import express from 'express';
import Core from '~/Core';

// Development entry (bundled through ENTRYPOINT by the dev config).
const server = express();
server.use(cors({ exposedHeaders: 'x-request-id' }));

async function bootstrap() {
  const httpServer = server.listen(process.env.PORT || 3000, async () => {
    server.use(await Core.init({}, httpServer, server));
  });
}

bootstrap();
