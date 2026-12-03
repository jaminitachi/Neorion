package router

import (
	"net/http"

	"github.com/gin-gonic/gin"
)

type UIRouter struct{}

func NewUIRouter() *UIRouter {
	return &UIRouter{}
}

// Register serves the web UI under the base URL.
func (u *UIRouter) Register(r *gin.Engine, baseURLPath string) {
	r.GET(baseURLPath+"/robots.txt", func(ctx *gin.Context) {
		ctx.String(http.StatusOK, "User-agent: *")
	})
	r.NoRoute(func(ctx *gin.Context) {
		ctx.Status(http.StatusNotFound)
	})
}
