package settings

import (
	"encoding/json"
	"os"
)

type Settings struct {
	Addr   string `json:"addr"`
	Secret string `json:"secret"`
}

var loaded = Settings{Addr: ":8080"}

func Load(path string) error {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return err
	}
	return json.Unmarshal(data, &loaded)
}

func Get() Settings { return loaded }
