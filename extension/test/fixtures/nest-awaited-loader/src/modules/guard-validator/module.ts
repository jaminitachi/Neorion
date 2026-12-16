import { Injectable, Module } from '@nestjs/common';

@Injectable()
export class GuardValidatorService {}

@Module({ providers: [GuardValidatorService] })
export class GuardValidatorModule {}
