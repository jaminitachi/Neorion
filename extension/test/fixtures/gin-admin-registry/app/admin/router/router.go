package router

import (
	"example.com/adminreg/app/admin/apis"
	"example.com/adminreg/pkg/sdk"
	"github.com/gin-gonic/gin"
)

var (
	routerNoCheckRole = make([]func(*gin.RouterGroup), 0)
	routerCheckRole   = make([]func(v1 *gin.RouterGroup, authMiddleware gin.HandlerFunc), 0)
)

func InitSysRouter(r *gin.Engine, authMiddleware gin.HandlerFunc) *gin.RouterGroup {
	g := r.Group("")
	sysBaseRouter(g)
	sysCheckRoleRouterInit(g, authMiddleware)
	return g
}

func sysBaseRouter(r *gin.RouterGroup) {
	r.GET("/info", apis.Ping)
}

func sysCheckRoleRouterInit(r *gin.RouterGroup, authMiddleware gin.HandlerFunc) {
	v1 := r.Group("/api/v1")
	for _, f := range routerNoCheckRole {
		f(v1)
	}
	for _, f := range routerCheckRole {
		f(v1, authMiddleware)
	}
}

// Health is registered from another package that only fetches the engine.
func Health() {
	r := sdk.Runtime.GetEngine().(*gin.Engine)
	r.GET("/health", apis.Ping)
}
