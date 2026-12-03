package router

import (
	"example.com/adminsvc/app/apis"
	"github.com/gin-gonic/gin"
)

func init() {
	routerNoCheckRole = append(routerNoCheckRole, registerPostRouter)
}

func registerPostRouter(v1 *gin.RouterGroup) {
	api := apis.Post{}
	r := v1.Group("/post")
	{
		r.GET("", api.GetPage)
	}
}
