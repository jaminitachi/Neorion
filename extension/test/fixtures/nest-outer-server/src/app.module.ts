import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { HealthController } from '~/health/health.controller';
import { RequestIdMiddleware } from '~/health/request-id.middleware';
import { ThrottleGuard } from '~/health/throttle.guard';

@Module({
  controllers: [HealthController],
  providers: [{ provide: APP_GUARD, useClass: ThrottleGuard }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
