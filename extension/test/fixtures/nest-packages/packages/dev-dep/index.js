const core_1 = require("@nestjs/core");
class Guard { canActivate() { return true; } }
class DevModule {}
DevModule.providers = [{ provide: core_1.APP_GUARD, useClass: Guard }];
exports.DevModule = DevModule;
