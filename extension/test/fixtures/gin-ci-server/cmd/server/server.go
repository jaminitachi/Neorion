package main

import (
	"context"
	"net/http"
	"time"

	"github.com/urfave/cli/v3"

	"example.com/ciserver/server"
	"example.com/ciserver/server/router"
	"example.com/ciserver/server/router/middleware"
	"example.com/ciserver/server/store"
	"example.com/ciserver/server/web"
)

func run(ctx context.Context, c *cli.Command) error {
	if err := setupGlobals(c); err != nil {
		return err
	}
	_store, err := store.New(c.String("datasource"))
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
		middleware.Config(c),
		middleware.Store(_store),
	)
	return serve(ctx, c.String("server-addr"), handler)
}

func serve(ctx context.Context, addr string, handler http.Handler) error {
	srv := &http.Server{Addr: addr, Handler: handler}
	go func() {
		<-ctx.Done()
		_ = srv.Close()
	}()
	return srv.ListenAndServe()
}

func setupGlobals(c *cli.Command) error {
	server.Config.Server.Addr = c.String("server-addr")
	server.Config.Server.RootPath = c.String("root-path")
	server.Config.Server.Open = c.Bool("open")
	return nil
}
