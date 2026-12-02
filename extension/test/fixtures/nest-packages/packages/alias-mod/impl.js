const core_1 = require("@nestjs/core");
class Guard { canActivate() { return true; } }
class AliasModule {}
AliasModule.providers = [{ provide: core_1.APP_GUARD, useClass: Guard }];
exports.AliasModule = AliasModule;
