import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottleGuard } from '@acme/common/throttle.guard';
import { UsersModule } from '@acme/api/app/users/users.module';
import { HealthModule } from '@acme/api/app/health/health.module';

@Module({
  imports: [UsersModule, HealthModule],
  providers: [{ provide: APP_GUARD, useClass: ThrottleGuard }],
})
export class AppModule {}
