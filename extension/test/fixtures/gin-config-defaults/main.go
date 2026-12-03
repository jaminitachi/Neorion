package main

import (
	"log"

	"example.com/inventory/internal/config"
	"example.com/inventory/internal/server"
)

func main() {
	cfg := config.Load()
	r := server.New(cfg)
	log.Fatal(r.Run(cfg.Server.Addr))
}
