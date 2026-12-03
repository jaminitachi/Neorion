package cmd

import (
	"os"

	"github.com/spf13/cobra"

	"example.com/shop/internal/server"
	"example.com/shop/pkg/config"
)

var configYml string

var rootCmd = &cobra.Command{
	Use:          "shop",
	Short:        "Shop API server",
	SilenceUsage: true,
	PreRunE: func(cmd *cobra.Command, args []string) error {
		return config.Setup(configYml)
	},
	RunE: func(cmd *cobra.Command, args []string) error {
		return server.Run()
	},
}

func init() {
	rootCmd.PersistentFlags().StringVarP(&configYml, "config", "c", "configs/app.yaml", "configuration file")
}

func Execute() {
	if err := rootCmd.Execute(); err != nil {
		os.Exit(1)
	}
}
