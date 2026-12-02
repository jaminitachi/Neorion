const core_1 = require("@nestjs/core");
class Guard { canActivate() { return true; } }
class BareModule {}
BareModule.providers = [{ provide: core_1.APP_GUARD, useClass: Guard }];
exports.BareModule = BareModule;
