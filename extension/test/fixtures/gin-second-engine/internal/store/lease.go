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
	if err := ensureSchema(db); err != nil {
		return err
	}
	if finish != nil {
		return finish(db)
	}
	return nil
}

func (l *Lease) Release() { l.db = nil }

var runtimeLease *Lease

func SetRuntimeLease(lease *Lease) { runtimeLease = lease }

// RunMaintenance runs the scheduled maintenance steps on the open database.
func RunMaintenance() error {
	return Migrate(database.DB)
}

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
	if err := migration0(db); err != nil {
		return err
	}
	if err := migration1(db); err != nil {
		return err
	}
	if err := migration2(db); err != nil {
		return err
	}
	return migration3(db)
}
