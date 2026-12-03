package config

import (
	"fmt"

	"github.com/spf13/cobra"
)

var StartCmd = &cobra.Command{
	Use:     "config",
	Short:   "config",
	Example: "go-admin config",
	PreRun: func(cmd *cobra.Command, args []string) {
		fmt.Println("pre config")
	},
	RunE: func(cmd *cobra.Command, args []string) error {
		return run()
	},
}

func run() error {
	fmt.Println("config")
	return nil
}
