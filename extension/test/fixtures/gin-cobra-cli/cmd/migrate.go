package cmd

import (
	"example.com/fleetctl/internal/config"
	"example.com/fleetctl/internal/migrate"
	"github.com/spf13/cobra"
)

var migrateDir string

var migrateCmd = &cobra.Command{
	Use:   "migrate",
	Short: "Apply database migrations",
	RunE: func(cmd *cobra.Command, args []string) error {
		m := migrate.New(config.Current(), migrateDir)
		return m.Run()
	},
}

func init() {
	migrateCmd.Flags().StringVar(&migrateDir, "dir", "migrations", "migrations directory")
}
