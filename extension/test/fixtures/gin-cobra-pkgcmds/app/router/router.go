package router

import (
	"log"
	"os"

	"example.com/adminsvc/app/apis"
	"github.com/acme/sdk"
	"github.com/gin-gonic/gin"
)

var routerNoCheckRole = make([]func(*gin.RouterGroup), 0)

func InitRouter() {
	var r *gin.Engine
	h := sdk.Runtime.GetEngine()
	if h == nil {
		log.Fatal("not found engine...")
		os.Exit(-1)
	}
	switch h.(type) {
	case *gin.Engine:
		r = h.(*gin.Engine)
	default:
		log.Fatal("not support other engine")
		os.Exit(-1)
	}
	r.GET("/health", apis.Health)
	v1 := r.Group("/api/v1")
	examplesNoCheckRoleRouter(v1)
	registerUserRouter(v1)
	registerRoleRouter(v1)
}

func examplesNoCheckRoleRouter(v1 *gin.RouterGroup) {
	for _, f := range routerNoCheckRole {
		f(v1)
	}
}

func registerUserRouter(v1 *gin.RouterGroup) {
	api := apis.User{}
	r := v1.Group("/sys-user")
	{
		r.GET("", api.GetPage)
		r.GET("/:id", api.Get)
		r.POST("", api.Insert)
	}
}

func registerRoleRouter(v1 *gin.RouterGroup) {
	api := apis.Role{}
	r := v1.Group("/role")
	{
		r.GET("", api.GetPage)
		r.DELETE("/:id", api.Delete)
	}
}
