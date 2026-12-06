import { All, Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

@Controller('v2/items')
class ItemsController {
  @Get()
  list() { return []; }
}

@Controller()
class NotFoundController {
  @All('/v2/*')
  missing() { return { error: 'not found' }; }
}

@Module({ controllers: [NotFoundController] })
class FallbackModule {}

const metadata = {
  imports: [FallbackModule],
  controllers: [...(process.env.DISABLE_ITEMS === 'true' ? [] : [ItemsController])],
};

@Module(metadata)
class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  await app.listen(3000);
}
bootstrap();
