package router

import (
	"example.org/indirect/common"
	"github.com/gin-gonic/gin"
)

func init() {
	routerNoCheckRole = append(routerNoCheckRole, registerAuditRouter)
}

func registerAuditRouter(v1 *gin.RouterGroup) {
	v1.Use(common.Audit())
}
