package api

import (
	"log"
	"net/http"

	"example.com/adminreg/app/admin/router"
	"example.com/adminreg/common/middleware"
	"example.com/adminreg/pkg/sdk"
	"github.com/gin-gonic/gin"
	"github.com/spf13/cobra"
)

var (
	configYml  string
	AppRouters = make([]func(), 0)
	StartCmd   = &cobra.Command{
		Use:   "server",
		Short: "Start API server",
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
	r := gin.New()
	middleware.InitMiddleware(r)
	sdk.Runtime.SetEngine(r)
}

func run() error {
	for _, f := range AppRouters {
		f()
	}
	srv := &http.Server{Addr: ":8000", Handler: sdk.Runtime.GetEngine()}
	if err := srv.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
	return nil
}
