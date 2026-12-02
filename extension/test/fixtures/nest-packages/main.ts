import { applyDecorators, Controller, Get, Module, Post, SerializeOptions, SetMetadata, UseGuards } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { InertModule } from 'inert-mod';
import { TypedModule } from 'typed-mod';
import { HookedModule } from 'hooked-mod';
import { WrapperModule } from 'wrapper-mod';
import { MissingModule } from 'missing-mod';

class RoleGuard {}

export const Roles = Reflector.createDecorator<string[]>();
export const Public = () => SetMetadata('public', true);
export function Tagged(name: string) { return SetMetadata('tag', name); }
export const Described = (text: string) => applyDecorators(SetMetadata('description', text), Roles(['reader']), Public());
export function Guarded() { return applyDecorators(SetMetadata('guarded', true), UseGuards(RoleGuard)); }
export function Opaque() { return () => {}; }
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
}

@Module({ controllers: [Items] })
class Feature {}

@Module({ imports: [InertModule, InertModule.register({ imports: [Feature] }), TypedModule] })
class Inert {}

@Module({ imports: [Inert] })
class Root {}

async function bootstrap() {
  const app = await NestFactory.create(Root);
  await app.listen(3000);
}
bootstrap();
