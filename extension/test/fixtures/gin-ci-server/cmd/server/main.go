package main

import (
	"context"
	"os"

	"github.com/urfave/cli/v3"
)

func main() {
	app := &cli.Command{
		Name:   "ci-server",
		Usage:  "continuous integration server",
		Action: run,
		Flags:  flags,
		Commands: []*cli.Command{
			pingCommand,
		},
	}
	if err := app.Run(context.Background(), os.Args); err != nil {
		os.Exit(1)
	}
}
