package main

import (
	"log"
	"os"

	"example.com/relay/internal/api"
	"example.com/relay/internal/consumer"
	"example.com/relay/internal/settings"
	"github.com/urfave/cli/v2"
)

func main() {
	app := &cli.App{
		Name:   "relay",
		Usage:  "webhook relay",
		Before: func(c *cli.Context) error { return settings.Load(c.String("config")) },
		Flags: []cli.Flag{
			&cli.StringFlag{Name: "config", Value: "relay.json"},
		},
		Commands: []*cli.Command{
			{
				Name:   "serve",
				Usage:  "serve the HTTP API",
				Action: serve,
			},
			{
				Name:   "consume",
				Usage:  "forward queued webhooks",
				Action: func(c *cli.Context) error { return consumer.New(settings.Get()).Run(c.Context) },
			},
			{
				Name:   "version",
				Action: func(c *cli.Context) error { log.Println("relay dev"); return nil },
			},
		},
	}
	if err := app.Run(os.Args); err != nil {
		log.Fatal(err)
	}
}

func serve(c *cli.Context) error {
	return api.New(settings.Get()).Run()
}
