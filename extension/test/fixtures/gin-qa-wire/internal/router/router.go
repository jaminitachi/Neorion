package router

import "github.com/google/wire"

// ProviderSetRouter is the providers of the routers.
var ProviderSetRouter = wire.NewSet(NewAPIRouter, NewStaticRouter, NewUIRouter)
