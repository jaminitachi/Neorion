package version

import (
	"fmt"

	"github.com/spf13/cobra"
)

var StartCmd = &cobra.Command{
	Use:     "version",
	Short:   "version",
	Example: "go-admin version",
	PreRun: func(cmd *cobra.Command, args []string) {
		fmt.Println("pre version")
	},
	RunE: func(cmd *cobra.Command, args []string) error {
		return run()
	},
}

func run() error {
	fmt.Println("version")
	return nil
}
