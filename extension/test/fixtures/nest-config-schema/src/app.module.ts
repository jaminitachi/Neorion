import { Module } from '@nestjs/common';
import { AppConfigService } from './config/app-config.service';
import { OrdersController } from './orders.controller';

@Module({
  providers: [AppConfigService],
  controllers: [OrdersController],
})
export class AppModule {}
