"use strict";
// Review round 5: an installed module registering its own guarded GET /items/read, matched
// before the application's duplicate route.
const common_1 = require("@nestjs/common");
class DenyGuard { canActivate() { return false; } }
let ItemsController = class ItemsController { read() { return 'package'; } };
__decorate([(0, common_1.Get)('read'), (0, common_1.UseGuards)(DenyGuard)], ItemsController.prototype, "read", null);
ItemsController = __decorate([(0, common_1.Controller)('items')], ItemsController);
let RouteModule = class RouteModule {};
RouteModule = __decorate([(0, common_1.Module)({ controllers: [ItemsController] })], RouteModule);
function __decorate(decorators, target, key, desc) { return target; }
exports.RouteModule = RouteModule;
