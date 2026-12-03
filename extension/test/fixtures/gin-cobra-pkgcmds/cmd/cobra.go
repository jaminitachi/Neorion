package cmd

import (
	"errors"
	"fmt"
	"os"

	"example.com/adminsvc/cmd/api"
	"example.com/adminsvc/cmd/migrate"
	"example.com/adminsvc/cmd/version"
	"github.com/spf13/cobra"
)

var rootCmd = &cobra.Command{
	Use:          "adminsvc",
	SilenceUsage: true,
	Args: func(cmd *cobra.Command, args []string) error {
		if len(args) < 1 {
			return errors.New("requires at least one arg")
		}
		return nil
	},
	PersistentPreRunE: func(*cobra.Command, []string) error { return nil },
	Run: func(cmd *cobra.Command, args []string) {
		fmt.Println("usage: adminsvc server")
	},
}

func init() {
	rootCmd.AddCommand(migrate.StartCmd, api.StartCmd, version.StartCmd)
}

// Execute runs the selected command.
func Execute() {
	if err := rootCmd.Execute(); err != nil {
		os.Exit(-1)
	}
}
