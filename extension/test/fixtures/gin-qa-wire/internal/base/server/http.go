package server

import (
	"github.com/gin-gonic/gin"
	"github.com/google/wire"

	"example.com/qa/internal/base/middleware"
	"example.com/qa/internal/router"
)

// ProviderSetServer is the providers of the HTTP server.
var ProviderSetServer = wire.NewSet(NewHTTPServer)

// NewHTTPServer builds the engine of the application.
func NewHTTPServer(debug bool,
	staticRouter *router.StaticRouter,
	apiRouter *router.APIRouter,
	viewRouter *router.UIRouter,
	authUserMiddleware *middleware.AuthUserMiddleware,
	uiConf *UI,
) *gin.Engine {
	if debug {
		gin.SetMode(gin.DebugMode)
	} else {
		gin.SetMode(gin.ReleaseMode)
	}
	r := gin.New()
	r.Use(gin.Recovery(), middleware.ExtractAndSetAcceptLanguage)
	r.GET("/healthz", func(ctx *gin.Context) { ctx.String(200, "OK") })

	viewRouter.Register(r, uiConf.BaseURL)

	rootGroup := r.Group(uiConf.BaseURL)
	static := rootGroup.Group("")
	static.Use(authUserMiddleware.VisitAuth())
	staticRouter.RegisterStaticRouter(static)

	// The routes that must be available without logging in.
	mustUnAuthV1 := rootGroup.Group("/api/v1")
	apiRouter.RegisterMustUnAuthAPIRouter(authUserMiddleware, mustUnAuthV1)

	// The routes that work with or without a login.
	unAuthV1 := rootGroup.Group("/api/v1")
	unAuthV1.Use(authUserMiddleware.Auth(), authUserMiddleware.EjectUserBySiteInfo())
	apiRouter.RegisterUnAuthAPIRouter(unAuthV1)

	// The routes that need a login.
	authV1 := rootGroup.Group("/api/v1")
	authV1.Use(authUserMiddleware.MustAuthAndAccountAvailable())
	apiRouter.RegisterAPIRouter(authV1)

	adminAuthV1 := rootGroup.Group("/admin/api")
	adminAuthV1.Use(authUserMiddleware.AdminAuth())
	apiRouter.RegisterAdminAPIRouter(adminAuthV1)
	return r
}
