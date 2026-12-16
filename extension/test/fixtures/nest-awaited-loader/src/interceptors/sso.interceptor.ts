import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';

@Injectable()
export class SsoInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) { return next.handle(); }
}
