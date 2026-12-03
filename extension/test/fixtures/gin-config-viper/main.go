package main

import (
	"flag"
	"log"

	"example.com/inventory/internal/config"
	"example.com/inventory/internal/router"
)

func main() {
	cfgPath := flag.String("config", "config/settings.yml", "path to the settings file")
	flag.Parse()
	cfg, err := config.Load(*cfgPath)
	if err != nil {
		log.Fatal(err)
	}
	r := router.New(cfg)
	log.Fatal(r.Run(cfg.Server.Addr))
}
