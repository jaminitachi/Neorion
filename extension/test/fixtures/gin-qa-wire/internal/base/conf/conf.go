package conf

import (
	"os"

	"gopkg.in/yaml.v3"

	"example.com/qa/internal/base/server"
)

// AllConfig is the whole configuration file.
type AllConfig struct {
	Debug  bool           `yaml:"debug"`
	Server *server.Server `yaml:"server"`
	UI     *server.UI     `yaml:"ui"`
}

func ReadConfig(configFilePath string) (c *AllConfig, err error) {
	c = &AllConfig{}
	content, err := os.ReadFile(configFilePath)
	if err != nil {
		return nil, err
	}
	if err := yaml.Unmarshal(content, c); err != nil {
		return nil, err
	}
	return c, nil
}
