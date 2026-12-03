import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppConfigService } from './config/app-config.service';
import { envSchema } from './config/env';
import { OrdersController } from './orders.controller';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, validationSchema: envSchema })],
  providers: [AppConfigService],
  controllers: [OrdersController],
})
export class AppModule {}
