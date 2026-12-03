package router

import (
	"example.com/adminreg/app/admin/apis"
	"example.com/adminreg/common/middleware"
	"github.com/gin-gonic/gin"
)

func init() {
	routerCheckRole = append(routerCheckRole, registerSysUserRouter)
}

func registerSysUserRouter(v1 *gin.RouterGroup, authMiddleware gin.HandlerFunc) {
	api := apis.SysUser{}
	r := v1.Group("/sys-user").Use(authMiddleware).Use(middleware.AuthCheckRole())
	{
		r.GET("", api.GetPage)
		r.GET("/:id", api.Get)
		r.POST("", api.Insert)
		r.DELETE("", api.Delete)
	}
}
