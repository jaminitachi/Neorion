import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './modules/app/module';
import { ResponseInterceptor } from './interceptors/response.interceptor';
import { SsoInterceptor } from './interceptors/sso.interceptor';

async function bootstrap() {
  const app = await NestFactory.create(await AppModule.register({ IS_GET_CONTEXT: false }), { bufferLogs: true });
  app.setGlobalPrefix('api');
  app.useGlobalInterceptors(new ResponseInterceptor(), new SsoInterceptor());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true }));
  await app.listen(3000);
}
bootstrap();
