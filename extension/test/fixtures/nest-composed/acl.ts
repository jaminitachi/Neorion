import { applyDecorators, SetMetadata, UseGuards, UseInterceptors, UsePipes } from '@nestjs/common';

export class AclGuard {}
export class AclInterceptor {}
export class AclPipe {}

// A composed decorator: metadata plus a guard and an interceptor.
export const Acl = (permission: string) =>
  applyDecorators(SetMetadata('permission', permission), UseGuards(AclGuard), UseInterceptors(AclInterceptor));

// One level of indirection through another composed decorator.
export function Secured() {
  return applyDecorators(Acl('secured'), UsePipes(AclPipe));
}

// Metadata only: no request layer.
export const Tagged = (tag: string) => applyDecorators(SetMetadata('tag', tag), SetMetadata('audience', 'public'));
