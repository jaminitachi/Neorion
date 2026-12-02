const core = require("@nestjs/core");
class CModule {} CModule.providers = [{ provide: core.APP_INTERCEPTOR, useValue: { intercept: (c, n) => n.handle() } }];
exports.CModule = CModule;
