package main

import (
	"net/http"

	routes "example.org/fixture/routes"
	g "github.com/gin-gonic/gin"
)

func Before(c *g.Context)             {}
func Late(c *g.Context)               {}
func Audit(c *g.Context)              {}
func Endpoint(c *g.Context)           {}
func Wrap(enabled bool) g.HandlerFunc { return Audit }

func withDynamic(router *g.RouterGroup, layers []g.HandlerFunc) {
	router.Use(layers...)
	router.GET("/opaque", Endpoint)
}

func recursive(g *g.RouterGroup, repeat bool) {
	if repeat {
		recursive(g, false)
	}
	g.GET("/recursive", Endpoint)
}

func dynamicPrefix() string {
	return runtimeConfig.Prefix
}

func main() {
	r := g.Default()
	r.RedirectTrailingSlash = false
	r.Use(Before)
	early := r.Group("/api")
	r.GET("/engine-early", Endpoint)
	r.Use(Late)
	r.GET("/engine-late", Endpoint)
	early.GET("/early", Endpoint)

	v := early.Group("/v1")
	v.Use(Wrap(false)).Use(Audit)
	routes.App.Install(v.Group("nested", Before))
	routes.Append(v)
	v.GET("/mutated", Endpoint)
	v = r.Group("/v2")
	{
		v.Use(Wrap(true))
		r.POST("/flat", Endpoint)
		v.POST("/grouped", Endpoint)
	}
	v.GET("", Endpoint)
	v.GET("/", Endpoint)
	v.GET("/fixed", Endpoint)
	v.GET("/:param", Endpoint)
	v.GET("/files/*rest", Endpoint)
	v.Handle(http.MethodConnect, "/proxy", Endpoint)
	v.Any("/all", Endpoint)
	v.Match([]string{http.MethodGet, http.MethodPatch}, "/match", Endpoint)
	spread := []g.HandlerFunc{Before, Wrap(false)}
	v.Group("/spread").Use(spread...).GET("", Endpoint)
	withDynamic(v.Group("/dynamic"), runtimeConfig.Layers)
	if g.Mode() == g.DebugMode {
		v.Use(Audit)
		v.GET("/debug", Endpoint)
	}
	v.GET("/after-debug", Endpoint)
	r.Group(dynamicPrefix()).GET("/suffix", Endpoint)
	recursive(r.Group("/branch"), runtimeConfig.Repeat)

	plain := g.New()
	plain.Use(Audit)
	plain.GET("/plain", Endpoint)
}

var runtimeConfig = readConfig()

func readConfig() struct {
	Prefix string
	Layers []g.HandlerFunc
	Repeat bool
} {
	return struct {
		Prefix string
		Layers []g.HandlerFunc
		Repeat bool
	}{}
}
