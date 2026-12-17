package webkit

import (
	"github.com/gin-gonic/gin"

	"example.com/webkit/kernel"
	"example.com/webkit/router"
)

// GetEngine returns the engine router.Init built.
func GetEngine() *gin.Engine { return router.GetEngine() }

// RegisterInitFunc registers a function kernel.Boot runs.
func RegisterInitFunc(fn func()) { kernel.RegisterInitFunc(fn) }
