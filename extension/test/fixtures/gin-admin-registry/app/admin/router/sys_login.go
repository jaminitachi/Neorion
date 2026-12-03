package router

import (
	"example.com/adminreg/app/admin/apis"
	"github.com/gin-gonic/gin"
)

func init() {
	routerNoCheckRole = append(routerNoCheckRole, registerLoginRouter)
}

func registerLoginRouter(v1 *gin.RouterGroup) {
	v1.POST("/login", apis.Login)
}
