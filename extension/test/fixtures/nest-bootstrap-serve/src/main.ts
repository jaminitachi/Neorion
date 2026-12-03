import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { startServer } from './bootstrap';
import { PageRenderer } from './render/page-renderer.service';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  void startServer(app, { renderer: PageRenderer, port: process.env.PORT ?? 3000 });
}
void bootstrap();
