package router

import (
	"example.org/indirect/trace"
	"github.com/gin-gonic/gin"
)

func init() {
	routerNoCheckRole = append(routerNoCheckRole, registerSysApiRouter)
}

func ListApi(c *gin.Context) { trace.LOG = append(trace.LOG, "handler ListApi"); c.Status(200) }

func registerSysApiRouter(v1 *gin.RouterGroup) {
	v1.GET("/sys-api/list", ListApi)
}
