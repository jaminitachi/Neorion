import { Module } from '@nestjs/common';
import { ItemsController } from './controllers/items.controller';
import { RecordsController } from './controllers/records.controller';

@Module({ controllers: [ItemsController, RecordsController] })
export class AppModule {}
