package migrate

import (
	"os"
	"path/filepath"
	"sort"

	"example.com/fleetctl/internal/config"
	"example.com/fleetctl/internal/store"
)

type Migrator struct {
	store *store.Store
	dir   string
}

func New(cfg config.Config, dir string) *Migrator {
	return &Migrator{store: store.Open(cfg.DSN), dir: dir}
}

func (m *Migrator) Run() error {
	files, err := m.walk(m.dir)
	if err != nil {
		return err
	}
	sort.Strings(files)
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		if err := m.store.Run(string(data)); err != nil {
			return err
		}
	}
	return m.store.Close()
}

// walk collects .sql files below dir.
func (m *Migrator) walk(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var files []string
	for _, entry := range entries {
		path := filepath.Join(dir, entry.Name())
		if entry.IsDir() {
			nested, err := m.walk(path)
			if err != nil {
				return nil, err
			}
			files = append(files, nested...)
		} else if filepath.Ext(path) == ".sql" {
			files = append(files, path)
		}
	}
	return files, nil
}
