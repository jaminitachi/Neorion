package router

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"example.com/ciserver/server"
	"example.com/ciserver/server/api"
	"example.com/ciserver/server/router/middleware/session"
	"example.com/ciserver/server/router/middleware/token"
	"example.com/ciserver/server/web"
)

// Load builds the engine that serves the API and the web UI.
func Load(noRouteHandler http.HandlerFunc, middleware ...gin.HandlerFunc) http.Handler {
	e := gin.New()
	e.UseRawPath = true
	e.Use(gin.Recovery())

	e.Use(func(c *gin.Context) {
		c.Header("X-Frame-Options", "DENY")
		c.Next()
	})
	e.Use(middleware...)
	e.Use(session.SetUser())
	e.Use(token.Refresh)

	e.NoRoute(gin.WrapF(noRouteHandler))

	base := e.Group(server.Config.Server.RootPath)
	{
		base.GET("/web-config.js", gin.WrapF(web.Config))
		base.GET("/logout", api.HandleLogout)
		base.GET("/healthz", api.Health)
	}

	apiRoutes(base)

	return e
}
