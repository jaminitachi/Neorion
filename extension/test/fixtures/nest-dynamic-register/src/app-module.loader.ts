import { UsersModule } from './users/users.module';

export class AppModuleLoader {
  static async loadModules(configs: { IS_GET_CONTEXT: boolean }) {
    const { ReportsModule } = await import('./reports/reports.module');
    return [UsersModule, ReportsModule];
  }
}
