package main

import (
	"os"

	"github.com/gin-gonic/gin"
)

func page(c *gin.Context)        { c.String(200, "page") }
func metricsAuth(c *gin.Context) { c.Next() }
func metrics(c *gin.Context)     { c.String(200, "metrics") }

func main() {
	r := gin.New()
	r.GET("/ops/:slug", page)
	if os.Getenv("ENABLE_METRICS") == "true" {
		r.GET(os.Getenv("METRICS_PREFIX")+"/metrics", metricsAuth, metrics)
	}
	r.GET("/health", page)
	if os.Getenv("ENABLE_DEBUG") == "true" {
		r.GET("/ops/debug", metricsAuth, metrics)
	}
	r.Run()
}
