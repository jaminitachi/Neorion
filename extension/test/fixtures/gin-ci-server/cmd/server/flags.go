package main

import (
	"github.com/spf13/cobra"

	"example.com/ciserver/server"
)

var (
	datasource string
	open       bool
)

func setupFlags(cmd *cobra.Command) {
	cmd.Flags().StringVar(&server.Config.Server.Addr, "server-addr", ":8000", "server address")
	cmd.Flags().StringVar(&server.Config.Server.RootPath, "root-path", "", "serve the UI and API under this path")
	cmd.Flags().StringVar(&datasource, "datasource", "ci.sqlite", "database file")
	cmd.Flags().BoolVar(&open, "open", false, "allow anyone to sign up")
}
