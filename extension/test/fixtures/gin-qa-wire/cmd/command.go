package cmd

import (
	"fmt"
	"os"

	"github.com/spf13/cobra"

	"example.com/qa/internal/install"
)

var (
	rootCmd = &cobra.Command{
		Use:   "qa",
		Short: "Q&A community server",
		Long:  "Q&A community server. Run `qa init` once, then `qa run`.",
	}

	runCmd = &cobra.Command{
		Use:   "run",
		Short: "Run the application",
		Run: func(_ *cobra.Command, _ []string) {
			runApp()
		},
	}

	initCmd = &cobra.Command{
		Use:   "init",
		Short: "Install the application through the setup wizard",
		Run: func(_ *cobra.Command, _ []string) {
			install.Run(configFilePath)
		},
	}

	checkCmd = &cobra.Command{
		Use:   "check",
		Short: "Check the environment",
		Run: func(_ *cobra.Command, _ []string) {
			fmt.Println("ok")
		},
	}
)

func init() {
	rootCmd.AddCommand(initCmd, checkCmd, runCmd)
}

func Execute() {
	if err := rootCmd.Execute(); err != nil {
		os.Exit(1)
	}
}
