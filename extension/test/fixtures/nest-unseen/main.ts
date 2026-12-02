import { Controller, Get, Module, UseGuards } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, APP_PIPE, NestFactory } from '@nestjs/core';
import { ZodValidationPipe } from 'nestjs-zod';
import { Auth, Cached, CurrentUser, IdParam, UUIDParam } from './decorators';
import { featureModules } from './modules';
import { setupApp } from './setup';

export class TimeoutInterceptor {
  constructor(readonly ms: number) {}
}
export class ErrorFilter {}
export class LastGuard {}

@Controller('items')
@Cached()
export class Items {
  @Get(':id')
  @Auth('admin')
  @UseGuards(LastGuard)
  show(@IdParam() id: number, @CurrentUser() user: unknown) {}

  @Get('uuid/:uuid')
  byUuid(@UUIDParam('uuid') uuid: string) {}
}

@Module({
  controllers: [Items],
  imports: [...featureModules()],
  providers: [
    { provide: APP_INTERCEPTOR, useFactory: () => new TimeoutInterceptor(5000) },
    { provide: APP_PIPE, useClass: ZodValidationPipe },
    { provide: APP_FILTER, useFactory: () => new ErrorFilter() },
  ],
})
class Root {}

async function bootstrap() {
  const app = await NestFactory.create(Root);
  await setupApp(app);
  await app.listen(3000);
}
bootstrap();
