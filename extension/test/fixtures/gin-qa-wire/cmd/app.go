package cmd

import (
	"github.com/gin-gonic/gin"
	"github.com/segmentio/appkit"
	"github.com/segmentio/appkit/transport/http"

	"example.com/qa/internal/base/server"
)

func newApplication(serverConf *server.Server, engine *gin.Engine) *appkit.Application {
	return appkit.NewApp(
		appkit.WithName("qa"),
		appkit.WithServer(http.NewServer(engine, serverConf.HTTP.Addr)),
	)
}
