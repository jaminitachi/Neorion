package store

import (
	"context"
	"os"
	"strings"

	"example.org/twoengines/internal/database"
	"gorm.io/gorm"
)

type Lease struct {
	ctx  context.Context
	path string
	db   *gorm.DB
}

func AcquireStartupMaintenance(ctx context.Context) (*Lease, error) {
	return &Lease{ctx: ctx}, nil
}

func IsPostgres() bool { return strings.HasPrefix(os.Getenv("DB_URL"), "postgres") }

func (l *Lease) InitDB(path string, finish func(*gorm.DB) error) error {
	l.path = path
	db, err := openDialect(path)
	if err != nil {
		return err
	}
	l.db = db
	database.DB = db
	if err := Migrate(db); err != nil {
		return err
	}
	if finish != nil {
		return finish(db)
	}
	return nil
}

func (l *Lease) Release() { l.db = nil }

func openDialect(path string) (*gorm.DB, error) { return gorm.Open(nil, &gorm.Config{}) }

func EnsureFirstUser() (string, string, error) {
	db := database.DB
	var count int64
	if err := db.Table("users").Count(&count).Error; err != nil {
		return "", "", err
	}
	if count > 0 {
		return "", "", nil
	}
	return "admin", "admin", db.Transaction(func(tx *gorm.DB) error {
		return tx.Exec("INSERT INTO users(name) VALUES ('admin')").Error
	})
}

func RecoverPending(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		return backfill0(tx)
	})
}

func Migrate(db *gorm.DB) error {
	for _, step := range []func(*gorm.DB) error{migration0, migration1, migration2, migration3} {
		if err := step(db); err != nil {
			return err
		}
	}
	return nil
}
