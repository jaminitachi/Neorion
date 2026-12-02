class GlobalModule { constructor(config) { config.addGlobalGuard({ canActivate: () => false }); } }
exports.GlobalModule = GlobalModule;
