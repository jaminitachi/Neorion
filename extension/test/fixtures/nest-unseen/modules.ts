import { Controller, Get, Module } from '@nestjs/common';

@Controller('dev')
class DevTools {
  @Get('ping')
  ping() {}
}

@Controller('prod')
class ProdTools {
  @Get('ping')
  ping() {}
}

@Controller('shared')
class SharedTools {
  @Get('ping')
  ping() {}
}

@Module({ controllers: [DevTools] })
export class DevModule {}

@Module({ controllers: [ProdTools] })
export class ProdModule {}

@Module({ controllers: [SharedTools] })
export class SharedModule {}

const common = [SharedModule];

// Module imports chosen by an environment variable with a literal default.
export function featureModules() {
  const modules = [...common];
  switch (process.env.APP_MODE || 'development') {
    case 'production':
      modules.push(ProdModule);
      break;
    default:
      modules.push(DevModule);
  }
  return modules;
}
