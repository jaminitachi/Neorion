class AdapterModule { constructor(host) { host.httpAdapter.getInstance().use((req, res, next) => next()); } }
exports.AdapterModule = AdapterModule;
