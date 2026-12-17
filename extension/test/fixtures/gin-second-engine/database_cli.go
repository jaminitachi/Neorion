package main

import (
	"context"
	"log"

	"example.org/twoengines/internal/config"
	"example.org/twoengines/internal/store"
	"gorm.io/gorm"
)

func openStore(finish func(*gorm.DB) error) (*store.Lease, error) {
	lease, err := store.AcquireStartupMaintenance(context.Background())
	if err != nil {
		return nil, err
	}
	if err := lease.InitDB(config.GetDBPath(), finish); err != nil {
		lease.Release()
		return nil, err
	}
	return lease, nil
}

func closeStore(lease *store.Lease) {
	if lease != nil {
		lease.Release()
	}
}

func migrateOnly() {
	lease, err := openStore(func(db *gorm.DB) error { return store.Migrate(db) })
	if err != nil {
		log.Fatal(err)
	}
	closeStore(lease)
}
