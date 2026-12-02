"use strict";
const core_1 = require("@nestjs/core");
const lib = require("./lib");
const plain = require("plain-lib");
class DeepModule {}
DeepModule.reflector = core_1.Reflector;
exports.DeepModule = DeepModule;
