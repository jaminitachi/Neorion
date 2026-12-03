package server

import (
	"fmt"

	"github.com/gin-contrib/pprof"
	"github.com/gin-gonic/gin"

	"example.com/shop/internal/handlers"
	"example.com/shop/internal/middleware"
	"example.com/shop/pkg/config"
)

func NewRouter() *gin.Engine {
	r := gin.New()
	r.Use(gin.Recovery())
	if config.HttpsConfig.Enabled {
		r.Use(middleware.ForceHTTPS())
	}
	if config.CorsConfig.Enabled {
		r.Use(middleware.Cors())
	}
	if gin.Mode() == gin.DebugMode {
		r.Use(middleware.DebugLog)
	}
	if gin.IsDebugging() {
		r.Use(middleware.Trace)
	}
	r.Use(middleware.RequestID())
	r.GET("/healthz", handlers.Health)
	api := r.Group("/api")
	api.GET("/products", handlers.ListProducts)
	if config.PprofConfig.Enabled {
		pprof.Register(r)
		r.GET("/debug/vars", handlers.Vars)
	}
	return r
}

func Run() error {
	r := NewRouter()
	return r.Run(fmt.Sprintf(":%d", config.HttpsConfig.Port))
}
