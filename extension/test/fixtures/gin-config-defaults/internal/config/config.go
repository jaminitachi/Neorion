package config

import "github.com/spf13/viper"

type ServerConfig struct {
	Addr  string
	Debug bool
}

// Config is built from the defaults below; viper keys override the feature switches.
type Config struct {
	Server      ServerConfig
	AccessLog   bool
	RateLimit   bool
	Profiling   bool
	Environment string
}

func Default() *Config {
	return &Config{
		Server:      ServerConfig{Addr: ":8080", Debug: false},
		AccessLog:   true,
		Environment: "development",
	}
}

func init() {
	viper.SetDefault("rate_limit", false)
	viper.SetDefault("profiling", true)
}

func Load() *Config {
	cfg := Default()
	cfg.RateLimit = viper.GetBool("rate_limit")
	cfg.Profiling = viper.GetBool("profiling")
	return cfg
}
