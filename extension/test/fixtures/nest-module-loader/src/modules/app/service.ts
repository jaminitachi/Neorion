import { Injectable } from '@nestjs/common';

@Injectable()
export class AppService {
  health() { return { status: 'ok' }; }
}

@Injectable()
export class ShutdownHook {}

@Injectable()
export class SchedulerA {}

@Injectable()
export class SchedulerB {}
