import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ReqCtxMiddleware } from './middleware';

// Binds a request context for every route.
@Module({ providers: [ReqCtxMiddleware] })
export class ReqCtxModule implements NestModule {
  configure(consumer: MiddlewareConsumer): any {
    consumer
      .apply(ReqCtxMiddleware).forRoutes('*');
  }
}
