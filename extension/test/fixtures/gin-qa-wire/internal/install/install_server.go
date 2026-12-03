package install

import (
	"net/http"

	"github.com/gin-gonic/gin"
)

// NewInstallHTTPServer builds the engine of the setup wizard.
func NewInstallHTTPServer() *gin.Engine {
	r := gin.New()
	gin.SetMode(gin.DebugMode)
	r.GET("/healthz", func(ctx *gin.Context) { ctx.String(http.StatusOK, "OK") })

	installApi := r.Group("")
	installApi.GET("/installation/language/options", LangOptions)
	installApi.POST("/installation/db/check", CheckDatabase)
	installApi.POST("/installation/init", InitEnvironment)
	installApi.POST("/installation/base-info", InitBaseInfo)
	return r
}
