import { CanActivate, Injectable } from '@nestjs/common';

@Injectable()
export class DelegationGuard implements CanActivate {
  canActivate() { return true; }
}

@Injectable()
export class FeatureAbilityGuard implements CanActivate {
  canActivate() { return true; }
}

@Injectable()
export class EditionGuard implements CanActivate {
  canActivate() { return true; }
}
