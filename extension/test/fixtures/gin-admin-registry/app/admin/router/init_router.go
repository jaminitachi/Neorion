package router

import (
	"log"
	"os"

	"example.com/adminreg/common/middleware"
	"example.com/adminreg/pkg/sdk"
	"github.com/gin-gonic/gin"
)

// InitRouter fetches the engine the server command stored and registers every router.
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
	authMiddleware := middleware.AuthInit()
	InitSysRouter(r, authMiddleware)
	Health()
}
