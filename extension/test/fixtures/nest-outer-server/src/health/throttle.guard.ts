import { Injectable, type CanActivate } from '@nestjs/common';

@Injectable()
export class ThrottleGuard implements CanActivate {
  canActivate() {
    return true;
  }
}
