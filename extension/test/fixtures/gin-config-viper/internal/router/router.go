package router

import (
	"github.com/gin-contrib/pprof"
	"github.com/gin-gonic/gin"

	"example.com/inventory/internal/config"
)

func Metrics(c *gin.Context)    { c.Next() }
func Audit(c *gin.Context)      { c.Next() }
func ForceHTTPS(c *gin.Context) { c.Next() }
func Logger(c *gin.Context)     { c.Next() }
func Items(c *gin.Context)      { c.JSON(200, []string{}) }

func New(cfg *config.Config) *gin.Engine {
	r := gin.New()
	r.Use(Logger)
	if cfg.Features.Metrics {
		r.Use(Metrics)
	}
	if cfg.Features.Audit {
		r.Use(Audit)
	}
	if !cfg.Server.Https {
		// plain HTTP behind the load balancer
	} else {
		r.Use(ForceHTTPS)
	}
	if cfg.Server.EnablePprof {
		pprof.Register(r)
	}
	r.GET("/items", Items)
	return r
}
