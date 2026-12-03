import { CanActivate, Injectable } from '@nestjs/common';

@Injectable()
export class RequestIdGuard implements CanActivate {
  canActivate() {
    return true;
  }
}
