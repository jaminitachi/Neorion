const core = require("@nestjs/core");
const token = "AP" + "P_GUARD";
class ComputedModule {}
ComputedModule.providers = [{ provide: core[token], useValue: { canActivate: () => false } }];
exports.ComputedModule = ComputedModule;
