package migrate

import (
	"fmt"

	"github.com/spf13/cobra"
)

var StartCmd = &cobra.Command{
	Use:     "migrate",
	Short:   "migrate",
	Example: "go-admin migrate",
	PreRun: func(cmd *cobra.Command, args []string) {
		fmt.Println("pre migrate")
	},
	RunE: func(cmd *cobra.Command, args []string) error {
		return run()
	},
}

func run() error {
	fmt.Println("migrate")
	return nil
}
