import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { writeFileSync } from 'node:fs';
import { AppModule } from '../app.module';
import { configureApp } from '../bootstrap';
import { PageRenderer } from '../render/page-renderer.service';

async function generate() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false });
  await configureApp(app, { renderer: PageRenderer });
  const document = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('API').build());
  writeFileSync('openapi.json', JSON.stringify(document));
  await app.close();
}
void generate();
