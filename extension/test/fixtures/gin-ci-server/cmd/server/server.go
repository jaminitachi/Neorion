package main

import (
	"context"
	"net/http"
	"time"

	"github.com/spf13/cobra"

	"example.com/ciserver/server"
	"example.com/ciserver/server/router"
	"example.com/ciserver/server/router/middleware"
	"example.com/ciserver/server/store"
	"example.com/ciserver/server/web"
)

func run(cmd *cobra.Command, args []string) error {
	if err := setupGlobals(); err != nil {
		return err
	}
	_store, err := store.New(datasource)
	if err != nil {
		return err
	}
	ui, err := web.New()
	if err != nil {
		return err
	}
	handler := router.Load(
		ui.ServeHTTP,
		middleware.Logger(time.RFC3339, true),
		middleware.Version,
		middleware.Config(cmd),
		middleware.Store(_store),
	)
	return serve(cmd.Context(), server.Config.Server.Addr, handler)
}

func serve(ctx context.Context, addr string, handler http.Handler) error {
	srv := &http.Server{Addr: addr, Handler: handler}
	go func() {
		<-ctx.Done()
		_ = srv.Close()
	}()
	return srv.ListenAndServe()
}

func setupGlobals() error {
	server.Config.Server.Open = open
	return nil
}
