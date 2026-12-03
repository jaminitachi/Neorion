import { Module } from '@nestjs/common';
import { HealthController } from './items/health.controller';
import { ItemsController } from './items/items.controller';
import { PagesController } from './items/pages.controller';
import { PageRenderer } from './render/page-renderer.service';

@Module({
  controllers: [HealthController, ItemsController, PagesController],
  providers: [PageRenderer],
})
export class AppModule {}
