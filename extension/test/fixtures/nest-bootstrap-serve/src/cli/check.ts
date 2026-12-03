import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { PageRenderer } from '../render/page-renderer.service';

async function check() {
  const app = await NestFactory.create(AppModule, { logger: false });
  await app.init();
  app.get(PageRenderer);
  await app.close();
}
void check();
