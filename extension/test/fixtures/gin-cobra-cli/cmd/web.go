package cmd

import (
	"example.com/fleetctl/internal/config"
	"example.com/fleetctl/internal/httpapi"
	"github.com/spf13/cobra"
)

var webCmd = &cobra.Command{
	Use:   "web",
	Short: "Serve the HTTP API",
	RunE: func(cmd *cobra.Command, args []string) error {
		srv := httpapi.NewServer(config.Current())
		return srv.Start()
	},
}
