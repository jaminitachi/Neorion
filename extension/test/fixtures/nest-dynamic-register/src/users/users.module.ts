import { Controller, Get, Module, Param } from '@nestjs/common';

@Controller('users')
export class UsersController {
  @Get(':id')
  findOne(@Param('id') id: string) { return id; }
}

@Module({ controllers: [UsersController] })
export class UsersModule {}
