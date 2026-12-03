package main

import (
	"log"

	"example.com/catalog/internal/config"
	"example.com/catalog/internal/server"
)

func main() {
	server.ParseFlags()
	cfg := config.Load()
	r := server.New(cfg)
	log.Fatal(r.Run(cfg.Addr))
}
