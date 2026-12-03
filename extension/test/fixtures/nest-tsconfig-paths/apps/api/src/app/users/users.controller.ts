import { Controller, Get, Param, UseGuards, Version } from '@nestjs/common';
import { AuthGuard } from '@acme/common/auth.guard';
import { RolesGuard } from '@acme/common/roles.guard';

@Controller('users')
@UseGuards(AuthGuard)
export class UsersController {
  @Get(':id')
  @UseGuards(RolesGuard)
  findOne(@Param('id') id: string) { return { id }; }

  @Version('2')
  @Get()
  list() { return []; }
}
