import { Injectable, OnApplicationShutdown } from '@nestjs/common';

@Injectable()
export class ShutdownHook implements OnApplicationShutdown {
  onApplicationShutdown() {}
}
