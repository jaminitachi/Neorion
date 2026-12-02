const hooked = require("hooked-mod");
class WrapperModule {}
WrapperModule.imports = [hooked.HookedModule];
exports.WrapperModule = WrapperModule;
