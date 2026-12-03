package api

import (
	"log"
	"net/http"

	"example.org/indirect/common"
	"example.org/sdk"
	"example.org/indirect/trace"
	"github.com/gin-gonic/gin"
	"github.com/spf13/cobra"
)

var AppRouters = make([]func(), 0)

var StartCmd = &cobra.Command{
	Use: "server",
	PreRun: func(cmd *cobra.Command, args []string) {
		setup()
	},
	RunE: func(cmd *cobra.Command, args []string) error {
		return run()
	},
	PostRun: func(cmd *cobra.Command, args []string) {
		trace.Hook("server post-run")
	},
}

// Serve is replaced by the runtime check in main_test.go.
var Serve = func(srv *http.Server) error { return srv.ListenAndServe() }

func setup() {
	trace.Hook("server pre-run")
	initRouter()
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
	r.Use(common.RequestId())
}

func run() error {
	trace.Hook("server run")
	common.InitMiddleware(sdk.Runtime.GetEngine().(*gin.Engine))
	for _, f := range AppRouters {
		f()
	}
	srv := &http.Server{Addr: ":8000", Handler: sdk.Runtime.GetEngine()}
	return Serve(srv)
}
