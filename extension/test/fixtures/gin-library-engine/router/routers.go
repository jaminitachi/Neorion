package router

import (
	"log"

	"example.com/webkit"
	"github.com/gin-gonic/gin"

	"example.com/app/api/audit"
	"example.com/app/api/public"
	"example.com/app/api/user"
	"example.com/app/middleware"
)

// Health checks must keep the plain handler signature.
var _ gin.HandlerFunc = public.Healthz

func InitRouter() {
	r := webkit.GetEngine()
	// Before any route copies the middleware chain.
	if !useRedactingAccessLogger(r) {
		log.Println("Request logger not found on the engine")
	}
	r.GET("/healthz", public.Healthz)
	r.Use(middleware.UnixPeerAddr())
	r.Use(audit.LoggingMiddleware())
	r.Use(middleware.ScopedBodyLimit())
	r.Use(middleware.CORS())

	root := r.Group("/api", middleware.IPWhiteList())
	user.InitAuthRouter(root)
}
