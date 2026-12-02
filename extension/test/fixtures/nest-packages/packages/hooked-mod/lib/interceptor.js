class HookedInterceptor { intercept(context, next) { return next.handle(); } } exports.HookedInterceptor = HookedInterceptor;
