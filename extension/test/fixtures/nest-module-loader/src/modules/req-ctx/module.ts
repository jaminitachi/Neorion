import { Injectable, MiddlewareConsumer, Module, NestMiddleware, NestModule } from '@nestjs/common';

@Injectable()
export class ReqCtxMiddleware implements NestMiddleware {
  use(req: any, res: any, next: () => void) { next(); }
}

@Module({ providers: [ReqCtxMiddleware] })
export class ReqCtxModule implements NestModule {
  configure(consumer: MiddlewareConsumer): any {
    consumer.apply(ReqCtxMiddleware).forRoutes('*');
  }
}
