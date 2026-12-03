//go:build wireinject
// +build wireinject

package cmd

import (
	"github.com/google/wire"
	"github.com/segmentio/appkit"

	"example.com/qa/internal/base/middleware"
	"example.com/qa/internal/base/server"
	"example.com/qa/internal/controller"
	"example.com/qa/internal/repo"
	"example.com/qa/internal/router"
	"example.com/qa/internal/service"
)

// initApplication wires the application. The generated body is in wire_gen.go.
func initApplication(debug bool, serverConf *server.Server, uiConf *server.UI) (*appkit.Application, func(), error) {
	panic(wire.Build(
		server.ProviderSetServer,
		router.ProviderSetRouter,
		controller.ProviderSetController,
		service.ProviderSetService,
		repo.ProviderSetRepo,
		middleware.ProviderSetMiddleware,
		newApplication,
	))
}
