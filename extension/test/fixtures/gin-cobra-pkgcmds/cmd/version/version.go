package version

import (
	"fmt"

	"github.com/spf13/cobra"
)

var StartCmd = &cobra.Command{
	Use:   "version",
	Short: "Get version info",
	RunE: func(cmd *cobra.Command, args []string) error {
		return run()
	},
}

func run() error {
	fmt.Println("1.0.0")
	t2 := helper()
	return t2.Execute()
}

func helper() interface{ Execute() error } {
	return &cobra.Command{Use: "inner"}
}
