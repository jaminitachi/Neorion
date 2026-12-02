const b = require("cyc-b"); const c = require("cyc-c");
class AModule {} AModule.imports = [b.BModule, c.CModule]; exports.AModule = AModule;
