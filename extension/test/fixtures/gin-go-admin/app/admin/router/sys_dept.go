package router

import (
	"github.com/gin-gonic/gin"

	"go-admin/app/admin/apis"
)

func init() {
	routerNoCheckRole = append(routerNoCheckRole, registerDeptRouter)
}

func registerDeptRouter(v1 *gin.RouterGroup) {
	api := apis.SysDept{}
	r := v1.Group("/dept")
	{
		r.GET("/tree", api.Get2Tree)
	}
}
