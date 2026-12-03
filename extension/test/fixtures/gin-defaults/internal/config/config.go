package config

import "os"

// Config holds the service settings. Defaults are set in code; the environment may override them.
type Config struct {
	Addr        string
	Debug       bool
	Compression bool
	Env         string
}

func Default() *Config {
	return &Config{Addr: ":8080", Debug: false, Compression: true}
}

func Load() *Config {
	cfg := Default()
	if os.Getenv("APP_DEBUG") == "true" {
		cfg.Debug = true
	}
	if os.Getenv("DISABLE_COMPRESSION") != "" {
		cfg.Compression = false
	}
	cfg.Env = os.Getenv("APP_ENV")
	if port := os.Getenv("PORT"); port != "" {
		cfg.Addr = ":" + port
	}
	return cfg
}

func (c *Config) IsProduction() bool {
	return c.Env == "production"
}
