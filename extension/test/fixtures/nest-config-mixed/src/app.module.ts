import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppConfigModule } from './config/app-config.module';
import { OrdersController } from './orders.controller';

@Module({
  imports: [ConfigModule.forRoot(), AppConfigModule],
  controllers: [OrdersController],
})
export class AppModule {}
