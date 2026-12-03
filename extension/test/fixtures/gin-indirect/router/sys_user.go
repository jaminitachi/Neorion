package router

import (
	"example.org/indirect/common"
	"example.org/indirect/jwt"
	"example.org/indirect/trace"
	"github.com/gin-gonic/gin"
)

func init() {
	routerCheckRole = append(routerCheckRole, registerSysUserRouter)
}

func GetUser(c *gin.Context) { trace.LOG = append(trace.LOG, "handler GetUser"); c.Status(200) }

func registerSysUserRouter(v1 *gin.RouterGroup, authMiddleware *jwt.GinJWTMiddleware) {
	r := v1.Group("/sys-user").Use(authMiddleware.MiddlewareFunc()).Use(common.AuthCheckRole())
	{
		r.GET("/:id", GetUser)
	}
}
