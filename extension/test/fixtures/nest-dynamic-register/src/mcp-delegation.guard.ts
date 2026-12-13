import { CanActivate, Injectable } from '@nestjs/common';

@Injectable()
export class McpDelegationGuard implements CanActivate {
  canActivate() { return true; }
}
