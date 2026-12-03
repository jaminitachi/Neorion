package cmd

import (
	"time"

	"example.com/fleetctl/internal/config"
	"example.com/fleetctl/internal/jobs"
	"example.com/fleetctl/internal/scheduler"
	"github.com/spf13/cobra"
)

var cronCmd = &cobra.Command{
	Use:   "cron",
	Short: "Run periodic maintenance",
	RunE: func(cmd *cobra.Command, args []string) error {
		s := scheduler.New()
		s.Every(time.Hour, func() { jobs.Cleanup(config.Current()) })
		s.Every(24*time.Hour, jobs.Compact)
		return s.Start()
	},
}
