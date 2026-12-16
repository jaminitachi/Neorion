package config

import "os"

var dbPath = "data/app.db"

func GetDBPath() string {
	if v := os.Getenv("DB_PATH"); v != "" {
		return v
	}
	return dbPath
}
