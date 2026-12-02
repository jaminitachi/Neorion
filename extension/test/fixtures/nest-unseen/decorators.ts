import {
  applyDecorators, createParamDecorator, Param, ParseIntPipe, ParseUUIDPipe, SetMetadata, UseGuards, UseInterceptors
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';

export class SessionGuard {}
export class RoleGuard {}
export class AuditInterceptor {}
export class CacheInterceptor {}

export const Roles = (...roles: string[]) => SetMetadata('roles', roles);

// A composite decorator with parameters and a local constant.
export function Auth(...roles: string[]) {
  const key = 'auth';
  return applyDecorators(
    Roles(...roles),
    UseGuards(SessionGuard, RoleGuard),
    ApiBearerAuth(),
    UseInterceptors(AuditInterceptor),
    SetMetadata(key, true),
  );
}

export const Cached = () => UseInterceptors(CacheInterceptor);

export function IdParam() {
  return Param('id', new ParseIntPipe());
}

export const UUIDParam = (property: string, ...pipes: unknown[]) => Param(property, new ParseUUIDPipe(), ...pipes);

export function CurrentUser() {
  return createParamDecorator((data: unknown, context: unknown) => context)();
}
