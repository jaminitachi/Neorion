package main

import (
	"os"

	"github.com/spf13/cobra"
)

func main() {
	app := &cobra.Command{
		Use:   "ci-server",
		Short: "continuous integration server",
		RunE:  run,
	}
	setupFlags(app)
	app.AddCommand(pingCommand)
	if err := app.Execute(); err != nil {
		os.Exit(1)
	}
}
