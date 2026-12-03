import { CanActivate, Controller, DynamicModule, Get, Injectable, Module, Provider, UseGuards } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';

@Injectable()
export class AuthGuard implements CanActivate {
  canActivate() { return true; }
}

@Injectable()
export class TokenService {}

export const AUTH_OPTIONS = 'AUTH_OPTIONS';

@Controller('auth')
export class AuthController {
  @Get('me')
  me() { return 'me'; }
}

// Imported only through its own async register(), which returns early on one branch.
@Module({ controllers: [AuthController], providers: [TokenService] })
export class AuthModule {
  static async register() {
    if (process.env.AUTH_DISABLED) {
      return { module: AuthModule };
    }
    const secret = await Promise.resolve(process.env.SECRET);
    return { module: AuthModule, providers: [TokenService, { provide: AUTH_OPTIONS, useValue: { secret } }], exports: [TokenService] };
  }
}

@Controller('config')
export class ConfigController {
  @Get()
  read() { return 'config'; }
}

@Module({ controllers: [ConfigController] })
export class SettingsModule {
  static forRoot() {
    return { module: this, providers: [{ provide: 'SETTINGS', useValue: {} }], global: true };
  }
}

@Controller('health')
export class HealthController {
  @Get()
  check() { return 'ok'; }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}

@Module({})
export class OtherModule {
  static register() {
    return { module: HealthModule };
  }
}

// Registers a global guard.
@Module({ providers: [{ provide: APP_GUARD, useClass: AuthGuard }] })
export class GuardModule {}

// Named lists built with push() hold more than their initializer.
@Module({})
export class PushModule {
  static forRoot(enabled: boolean): DynamicModule {
    const providers: Provider[] = [{ provide: 'PUSH_OPTIONS', useValue: { enabled } }];
    if (enabled) providers.push({ provide: APP_GUARD, useClass: AuthGuard });
    return { module: PushModule, providers };
  }
}

@Module({})
export class ImportsModule {
  static forRoot(enabled: boolean): DynamicModule {
    const imports: DynamicModule['imports'] = [];
    if (enabled) imports.push(GuardModule);
    return { module: ImportsModule, imports };
  }
}

// An object built in a variable and changed before it is returned.
@Module({})
export class AssignedModule {
  static forRoot(enabled: boolean): DynamicModule {
    const mod: DynamicModule = { module: AssignedModule, providers: [TokenService] };
    if (enabled) Object.assign(mod, { imports: [GuardModule] });
    return mod;
  }
}

// A named list that is only read.
@Module({})
export class ListModule {
  static forRoot(): DynamicModule {
    const providers: Provider[] = [TokenService, { provide: 'LIST_OPTIONS', useValue: {} }];
    return { module: ListModule, providers, exports: providers };
  }
}

@Controller('app')
@UseGuards(AuthGuard)
export class AppController {
  @Get()
  index() { return 'app'; }
}

@Module({
  imports: [AuthModule.register(), SettingsModule.forRoot(), OtherModule.register()],
  controllers: [AppController],
})
export class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  await app.listen(3000);
}
bootstrap();
