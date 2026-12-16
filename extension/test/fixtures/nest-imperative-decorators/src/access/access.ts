import { Injectable, SetMetadata, UseInterceptors } from '@nestjs/common';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';

@Injectable()
export class PermInterceptor implements NestInterceptor {
  async intercept(context: ExecutionContext, next: CallHandler) {
    return next.handle();
  }
}

export const Perm =
  (
    permissionName: string,
    {
      scope = 'base',
      allowedRoles,
      blockTokenAccess,
    }: {
      scope?: string;
      allowedRoles?: string[];
      blockTokenAccess?: boolean;
    } = {},
  ) =>
  (target: any, key?: string, descriptor?: PropertyDescriptor) => {
    SetMetadata('permission', permissionName)(target, key, descriptor);
    SetMetadata('scope', scope)(target, key, descriptor);
    SetMetadata('allowedRoles', allowedRoles)(target, key, descriptor);
    SetMetadata('blockTokenAccess', blockTokenAccess)(
      target,
      key,
      descriptor,
    );
    UseInterceptors(PermInterceptor)(target, key, descriptor);
  };
