import { Injectable, NestMiddleware } from '@nestjs/common';

@Injectable()
export class GateMiddleware implements NestMiddleware {
  use(req: any, res: any, next: () => void) { next(); }
}

@Injectable()
export class TraceMiddleware implements NestMiddleware {
  use(req: any, res: any, next: () => void) { next(); }
}

@Injectable()
export class MetricsMiddleware implements NestMiddleware {
  use(req: any, res: any, next: () => void) { next(); }
}
