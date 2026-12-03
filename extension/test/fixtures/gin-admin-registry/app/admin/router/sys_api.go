package router

import (
	"example.com/adminreg/app/admin/apis"
	"example.com/adminreg/common/middleware"
	"github.com/gin-gonic/gin"
)

func init() {
	routerCheckRole = append(routerCheckRole, registerSysApiRouter)
}

func registerSysApiRouter(v1 *gin.RouterGroup, authMiddleware gin.HandlerFunc) {
	api := apis.SysApi{}
	r := v1.Group("/sys-api").Use(authMiddleware).Use(middleware.AuthCheckRole())
	{
		r.GET("", api.GetPage)
		r.PUT("/:id", api.Update)
	}
}
