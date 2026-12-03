package app

import (
	"fmt"

	"github.com/spf13/cobra"
)

var StartCmd = &cobra.Command{
	Use:     "app",
	Short:   "app",
	Example: "go-admin app",
	PreRun: func(cmd *cobra.Command, args []string) {
		fmt.Println("pre app")
	},
	RunE: func(cmd *cobra.Command, args []string) error {
		return run()
	},
}

func run() error {
	fmt.Println("app")
	return nil
}
