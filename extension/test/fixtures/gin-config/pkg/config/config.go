// Package config loads the YAML settings file into package-level sections.
package config

import (
	"os"

	"gopkg.in/yaml.v3"
)

type Application struct {
	Name string `yaml:"name"`
	Mode string `yaml:"mode"`
}

type Https struct {
	Enabled bool `yaml:"enabled"`
	Port    int  `yaml:"port"`
}

type Cors struct {
	Enabled bool     `yaml:"enabled"`
	Origins []string `yaml:"origins"`
}

type Pprof struct {
	Enabled bool `yaml:"enabled"`
}

type Database struct {
	Dsn     string `yaml:"dsn"`
	MaxOpen int    `yaml:"max_open"`
}

var (
	ApplicationConfig = new(Application)
	HttpsConfig       = new(Https)
	CorsConfig        = new(Cors)
	PprofConfig       = new(Pprof)
	DatabaseConfig    = new(Database)
)

type app struct {
	Name  string `yaml:"name"`
	Mode  string `yaml:"mode"`
	Https *Https `yaml:"https"`
	Cors  *Cors  `yaml:"cors"`
	Pprof *Pprof `yaml:"pprof"`
}

type settings struct {
	App      app       `yaml:"app"`
	Database *Database `yaml:"database"`
}

// Setup reads the settings file and fills the package-level sections: app.https -> HttpsConfig, and so on.
func Setup(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	s := &settings{
		App:      app{Https: HttpsConfig, Cors: CorsConfig, Pprof: PprofConfig},
		Database: DatabaseConfig,
	}
	if err := yaml.Unmarshal(data, s); err != nil {
		return err
	}
	ApplicationConfig.Name = s.App.Name
	ApplicationConfig.Mode = s.App.Mode
	return nil
}
