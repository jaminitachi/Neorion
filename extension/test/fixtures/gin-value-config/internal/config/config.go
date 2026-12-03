package config

import (
	"log"
	"os"
)

type Config struct {
	BasePath string
	Version  string
}

func Default() Config {
	return Config{BasePath: "/svc", Version: "/v1"}
}

// LoadEnv overrides the base path only when the variable is set.
func (c *Config) LoadEnv() {
	if v := os.Getenv("BASE_PATH"); v != "" {
		c.BasePath = v
	}
}

// Log only reads the configuration.
func (c *Config) Log() {
	log.Println("base", c.BasePath, "version", c.Version)
}
