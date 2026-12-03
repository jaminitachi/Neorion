package api

import (
	"log"
	"net/http"

	"example.com/adminsvc/app/router"
	"example.com/adminsvc/common/config"
	"github.com/acme/sdk"
	"github.com/gin-gonic/gin"
	"github.com/spf13/cobra"
)

var (
	configYml  string
	AppRouters = make([]func(), 0)
	StartCmd   = &cobra.Command{
		Use:     "server",
		Short:   "Start API server",
		PreRun: func(cmd *cobra.Command, args []string) {
			setup()
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			return run()
		},
	}
)

func init() {
	StartCmd.PersistentFlags().StringVarP(&configYml, "config", "c", "config/settings.yml", "config file")
	AppRouters = append(AppRouters, router.InitRouter)
}

func setup() {
	config.Setup(configYml)
}

func run() error {
	initRouter()
	for _, f := range AppRouters {
		f()
	}
	srv := &http.Server{Addr: config.Addr(), Handler: sdk.Runtime.GetEngine()}
	if err := srv.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
	return nil
}

func initRouter() {
	var r *gin.Engine
	h := sdk.Runtime.GetEngine()
	if h == nil {
		h = gin.New()
		sdk.Runtime.SetEngine(h)
	}
	switch h.(type) {
	case *gin.Engine:
		r = h.(*gin.Engine)
	default:
		log.Fatal("not support other engine")
	}
	r.Use(gin.Recovery())
}
