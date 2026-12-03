import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { PageRenderer } from './render/page-renderer.service';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  void configureApp(app, { renderer: PageRenderer });
  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
