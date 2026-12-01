package routepack

import g "github.com/gin-gonic/gin"

type Installer struct{}
type Embedded struct{ Installer }
type Registry struct{ Embedded }

var App = &Registry{}

func Local(c *g.Context)    {}
func Endpoint(c *g.Context) {}

func (Installer) Install(router g.IRouter) {
	bind(router)
}

func bind(router g.IRoutes) {
	router.GET("/:id", Local, Endpoint)
}

func Append(router *g.RouterGroup) {
	router.Use(Local)
}
