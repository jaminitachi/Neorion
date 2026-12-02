"use strict";
const core_1 = require("@nestjs/core");
class ExportsGuard { canActivate() { return true; } }
class ExportsModule {}
ExportsModule.providers = [{ provide: core_1.APP_GUARD, useClass: ExportsGuard }];
exports.ExportsModule = ExportsModule;
