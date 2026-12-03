import { Injectable } from '@nestjs/common';

@Injectable()
export class PageRenderer {
  middleware() {
    return (req: unknown, res: unknown, next: () => void) => next();
  }
}
