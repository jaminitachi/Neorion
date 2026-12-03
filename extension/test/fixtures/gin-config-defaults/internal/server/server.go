package server

import (
	"github.com/gin-gonic/gin"

	"example.com/inventory/internal/config"
	"example.com/inventory/internal/handlers"
	"example.com/inventory/internal/middleware"
)

func New(cfg *config.Config) *gin.Engine {
	r := gin.New()
	r.Use(gin.Recovery())
	if cfg.Server.Debug {
		r.Use(middleware.Debug())
	}
	if cfg.AccessLog {
		r.Use(middleware.AccessLog())
	}
	if cfg.RateLimit {
		r.Use(middleware.RateLimit)
	}
	if cfg.Profiling {
		r.Use(middleware.Profile)
	}
	if cfg.Environment == "production" {
		r.Use(middleware.Secure)
	}
	api := r.Group("/api")
	api.GET("/products", handlers.ListProducts)
	return r
}
