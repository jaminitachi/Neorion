import { Injectable } from '@nestjs/common';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';

@Injectable()
export class RateGuard {
  canActivate() { return true; }
}

@Injectable()
export class DataRateGuard {
  canActivate() { return true; }
}

@Injectable()
export class SessionGuard {
  canActivate() { return true; }
}

@Injectable()
export class QueryLimitInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    return next.handle();
  }
}
