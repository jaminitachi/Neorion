package config

import (
	"encoding/json"
	"os"
)

type Config struct {
	Addr        string   `json:"addr"`
	DSN         string   `json:"dsn"`
	CORSOrigins []string `json:"cors_origins"`
	QueueURL    string   `json:"queue_url"`
}

var current = Config{Addr: ":8080"}

// Load reads the config file, if any.
func Load(path string) error {
	if path == "" {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, &current)
}

func Current() Config {
	return current
}
