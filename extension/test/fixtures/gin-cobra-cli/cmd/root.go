package cmd

import (
	"fmt"
	"os"

	"example.com/fleetctl/internal/config"
	"github.com/spf13/cobra"
)

var cfgFile string

var rootCmd = &cobra.Command{
	Use:   "fleetctl",
	Short: "Fleet control plane",
	PersistentPreRunE: func(cmd *cobra.Command, args []string) error {
		return config.Load(cfgFile)
	},
}

// Execute runs the selected subcommand.
func Execute() {
	if err := rootCmd.Execute(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func init() {
	rootCmd.PersistentFlags().StringVar(&cfgFile, "config", "", "config file")
	rootCmd.AddCommand(webCmd, workerCmd, migrateCmd, cronCmd, versionCmd)
}
