import { Controller, Get } from '@nestjs/common';
import { Section } from '../common/routes';

@Controller(`${Section.Pages}`)
export class PagesController {
  @Get('home')
  home() {}
}
