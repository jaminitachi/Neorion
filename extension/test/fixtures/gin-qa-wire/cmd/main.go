package cmd

import (
	"context"
	"os"

	"example.com/qa/internal/base/conf"
)

var configFilePath = "configs/config.yaml"

func Main() {
	Execute()
}

func runApp() {
	c, err := conf.ReadConfig(configFilePath)
	if err != nil {
		os.Exit(1)
	}
	app, cleanup, err := initApplication(c.Debug, c.Server, c.UI)
	if err != nil {
		os.Exit(1)
	}
	defer cleanup()
	if err := app.Run(context.Background()); err != nil {
		os.Exit(1)
	}
}
