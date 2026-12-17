package main

import (
	"context"
	"flag"
	"net/http"

	"example.com/webkit"
	kitKernel "example.com/webkit/kernel"
	kitRouter "example.com/webkit/router"
	"example.com/webkit/settings"
	"github.com/gin-gonic/gin"

	"example.com/app/kernel"
	"example.com/app/middleware"
	"example.com/app/router"
)

func main() {
	var confPath, runMode string
	flag.StringVar(&confPath, "c", "conf/app.yaml", "config file")
	flag.StringVar(&runMode, "mode", gin.ReleaseMode, "gin mode")
	flag.Parse()
	ctx := context.Background()

	webkit.RegisterInitFunc(func() {
		defer kernel.RecoverWithLocalPanicLog()
		kernel.Boot(ctx)
		router.InitRouter()
	})
	settings.Init(confPath)
	gin.SetMode(runMode)
	kitRouter.Init()
	kitKernel.Boot(ctx)
	handler := middleware.LargeUploads(kitRouter.GetEngine())
	server := &http.Server{Addr: settings.Addr(), Handler: handler}
	_ = server.ListenAndServe()
}
