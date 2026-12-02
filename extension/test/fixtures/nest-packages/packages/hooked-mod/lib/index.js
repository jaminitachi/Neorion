"use strict";
const core_1 = require("@nestjs/core");
const interceptor_1 = require("./interceptor");
class HookedModule {}
HookedModule.providers = [{ provide: core_1.APP_INTERCEPTOR, useClass: interceptor_1.HookedInterceptor }];
exports.HookedModule = HookedModule;
