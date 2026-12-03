package server

import (
	"flag"
	"os"

	"github.com/gin-gonic/gin"

	"example.com/catalog/internal/config"
	"example.com/catalog/internal/handlers"
	"example.com/catalog/internal/middleware"
)

var trace = flag.Bool("trace", false, "trace every request")

func ParseFlags() { flag.Parse() }

func New(cfg *config.Config) *gin.Engine {
	r := gin.New()
	r.Use(gin.Recovery())
	if cfg.Debug {
		r.Use(gin.Logger())
	}
	if cfg.Compression {
		r.Use(middleware.Gzip())
	}
	if cfg.IsProduction() {
		r.Use(middleware.Secure())
	}
	if *trace {
		r.Use(middleware.Trace)
	}
	if os.Getenv("METRICS_TOKEN") != "" {
		r.Use(middleware.Metrics)
	}
	r.Use(middleware.RequestID())
	api := r.Group("/api")
	api.GET("/products", handlers.ListProducts)
	return r
}
