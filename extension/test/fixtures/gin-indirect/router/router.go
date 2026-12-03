package router

import (
	"log"
	"os"

	"example.org/indirect/jwt"
	"example.org/sdk"
	"example.org/indirect/trace"
	"github.com/gin-gonic/gin"
)

var (
	routerNoCheckRole = make([]func(*gin.RouterGroup), 0)
	routerCheckRole   []func(v1 *gin.RouterGroup, authMiddleware *jwt.GinJWTMiddleware)
)

func InitRouter() {
	var r *gin.Engine
	h := sdk.Runtime.GetEngine()
	if h == nil {
		log.Fatal("not found engine...")
		os.Exit(-1)
	}
	switch h.(type) {
	case *gin.Engine:
		r = h.(*gin.Engine)
	default:
		log.Fatal("not support other engine")
		os.Exit(-1)
	}
	authMiddleware := jwt.New("indirect")
	v1 := r.Group("/api/v1")
	for _, f := range routerNoCheckRole {
		f(v1)
	}
	for _, f := range routerCheckRole {
		f(v1, authMiddleware)
	}
	r.Use(trace.Layer("Late"))
}
