package main

import (
	"example.org/settings/internal/server"
	"example.org/settings/internal/service"
)

func main() {
	s := server.New(&service.ConfigService{})
	_ = s.Router().Run()
}
