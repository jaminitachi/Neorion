package main

import (
	"github.com/gin-gonic/gin"
	"github.com/spf13/pflag"

	"example.com/valuecfg/internal/config"
	"example.com/valuecfg/internal/options"
)

func main() {
	opts := options.Default()
	opts.AddFlags(pflag.CommandLine)
	pflag.Parse()
	cfg := config.Default()
	cfg.LoadEnv()
	stable := config.Default()
	stable.Log()
	prefix := "/v1"
	override := func() { prefix = "/v2" }
	override()

	r := gin.New()
	r.Use(gin.Recovery())
	admin := r.Group(opts.PathPrefix, adminAuth())
	admin.GET("/stats", adminStats)
	r.GET("/:section/stats", sectionStats)
	setupRouter(r, cfg)
	r.GET(prefix+"/ping", ping)
	r.GET(stable.Version+"/health", ping)
	r.Run(opts.Addr)
}

func setupRouter(r *gin.Engine, cfg config.Config) {
	api := r.Group(cfg.BasePath)
	api.GET("/items", ping)
}

func adminAuth() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func adminStats(c *gin.Context)   {}
func sectionStats(c *gin.Context) {}
func ping(c *gin.Context)         {}
