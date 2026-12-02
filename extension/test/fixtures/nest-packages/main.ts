import { applyDecorators, Controller, Get, Module, Post, SerializeOptions, SetMetadata, UseGuards } from '@nestjs/common';
import { APP_GUARD, NestFactory, Reflector } from '@nestjs/core';
import { InertModule } from 'inert-mod';
import { TypedModule } from 'typed-mod';
import { HookedModule } from 'hooked-mod';
import { WrapperModule } from 'wrapper-mod';
import { MissingModule } from 'missing-mod';
import { ExportsModule } from 'exports-mod';
import { AModule } from 'cyc-a';
import { BModule } from 'cyc-b';
import { EscapeModule } from 'escape-mod';
import { GlobalModule } from 'global-mod';
import { AdapterModule } from 'adapter-mod';
import { ReexportModule } from 'reexport-mod';

class RoleGuard {}

export const Roles = Reflector.createDecorator<string[]>();
export const Public = () => SetMetadata('public', true);
export function Tagged(name: string) { return SetMetadata('tag', name); }
export const Described = (text: string) => applyDecorators(SetMetadata('description', text), Roles(['reader']), Public());
export function Guarded() { return applyDecorators(SetMetadata('guarded', true), UseGuards(RoleGuard)); }
export function Opaque() { return () => {}; }
// Nest reads these keys itself (__guards__ etc.): not metadata-only.
export function Sneaky() { return applyDecorators(SetMetadata('__guards__', [RoleGuard])); }
export const Intercepted = Reflector.createDecorator<string>({ key: '__interceptors__' });
export const Keyed = (key: string) => SetMetadata(key, true);
// A composed route decorator overwrites the path/method the method's own decorator declares.
export const Alias = (path: string) => applyDecorators(Get(path));
export function Routed() { return applyDecorators(SetMetadata('routed', true), Get('other')); }
function options() { return {}; }

@Controller('items')
@Public()
class Items {
  @Get('read')
  @Roles(['admin'])
  @Tagged('read')
  @Described('read one')
  @SerializeOptions({ groups: ['me'] })
  read() {}

  @Get('guarded')
  @Guarded()
  guarded() {}

  @Post('opaque')
  @Opaque()
  opaque() {}

  @Get('sneaky')
  @Sneaky()
  sneaky() {}

  @Get('direct')
  @SetMetadata('__guards__', [RoleGuard])
  direct() {}

  @Get('intercepted')
  @Intercepted('x')
  intercepted() {}

  @Get('keyed')
  @Keyed('__pipes__')
  keyed() {}

  @Alias('actual')
  @Get('reported')
  aliased() {}

  @Routed()
  @Get('routed')
  routed() {}
}

// A composed Controller decorator can overwrite the class's own controller path.
export const Area = (path: string) => applyDecorators(Controller(path));

@Controller('zone')
@Area('other')
class Zone {
  @Get('x')
  x() {}
}

@Module({ controllers: [Items, Zone] })
class Feature {}

@Module({ imports: [InertModule, InertModule.register({}), Feature, TypedModule] })
class Inert {}

@Module({ imports: [Inert] })
class Root {}

async function bootstrap() {
  const app = await NestFactory.create(Root);
  await app.listen(3000);
}
bootstrap();
