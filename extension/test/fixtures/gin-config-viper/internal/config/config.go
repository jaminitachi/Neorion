package config

import (
	"strings"

	"github.com/spf13/viper"
)

type ServerConfig struct {
	Addr        string `mapstructure:"addr"`
	EnablePprof bool   `mapstructure:"enable_pprof"`
	Https       bool   `mapstructure:"https"`
}

type Config struct {
	Server   ServerConfig `mapstructure:"server"`
	Features struct {
		Metrics bool
		Audit   bool `mapstructure:"audit"`
	} `mapstructure:"features"`
	Log struct {
		Level string `mapstructure:"level"`
	} `mapstructure:"log"`
}

func Load(path string) (*Config, error) {
	v := viper.New()
	v.SetConfigFile(path)
	v.SetEnvKeyReplacer(strings.NewReplacer(".", "_"))
	v.AutomaticEnv()
	v.SetDefault("server.addr", ":8080")
	v.SetDefault("features.audit", true)
	if err := v.ReadInConfig(); err != nil {
		return nil, err
	}
	var c Config
	if err := v.Unmarshal(&c); err != nil {
		return nil, err
	}
	return &c, nil
}
