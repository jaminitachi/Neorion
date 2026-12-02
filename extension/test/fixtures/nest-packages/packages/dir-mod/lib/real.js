const core_1 = require("@nestjs/core");
class Guard { canActivate() { return true; } }
class DirModule {}
DirModule.providers = [{ provide: core_1.APP_GUARD, useClass: Guard }];
exports.DirModule = DirModule;
