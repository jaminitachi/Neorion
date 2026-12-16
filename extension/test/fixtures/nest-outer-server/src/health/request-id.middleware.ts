import { Injectable, type NestMiddleware } from '@nestjs/common';

@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(req: any, _res: any, next: () => void) {
    req.id = req.headers['x-request-id'] ?? Date.now().toString(36);
    next();
  }
}
