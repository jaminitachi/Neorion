"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const common_1 = require("@nestjs/common");
const core_1 = require("@nestjs/core");
const plain = require("plain-lib");
class InertModule {
  static register(options = {}) {
    return { module: InertModule, imports: options.imports || [], providers: [{ provide: 'INERT_OPTIONS', useValue: options }] };
  }
}
exports.InertModule = InertModule;
