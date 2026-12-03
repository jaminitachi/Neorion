import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ItemsController } from './items.controller';
import { HealthController } from './health.controller';
import { ReportsController } from './reports.controller';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true })],
  controllers: [ItemsController, HealthController, ReportsController],
})
export class AppModule {}
