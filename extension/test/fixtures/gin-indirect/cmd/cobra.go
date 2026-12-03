package cmd

import (
	"os"

	"example.org/indirect/cmd/api"
	"example.org/indirect/cmd/version"
	"example.org/indirect/trace"
	"github.com/spf13/cobra"
)

var rootCmd = &cobra.Command{
	Use:          "app",
	SilenceUsage: true,
	PersistentPreRun: func(cmd *cobra.Command, args []string) {
		trace.Hook("root persistent pre-run")
	},
}

func init() {
	rootCmd.AddCommand(api.StartCmd)
	rootCmd.AddCommand(version.StartCmd)
}

func Execute() {
	if err := rootCmd.Execute(); err != nil {
		os.Exit(-1)
	}
}
