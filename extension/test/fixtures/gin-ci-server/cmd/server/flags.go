package main

import "github.com/urfave/cli/v3"

var flags = []cli.Flag{
	&cli.StringFlag{
		Sources: cli.EnvVars("CI_SERVER_ADDR"),
		Name:    "server-addr",
		Usage:   "server address",
		Value:   ":8000",
	},
	&cli.StringFlag{
		Sources: cli.EnvVars("CI_ROOT_PATH"),
		Name:    "root-path",
		Usage:   "serve the UI and API under this path",
	},
	&cli.StringFlag{
		Sources: cli.EnvVars("CI_DATASOURCE"),
		Name:    "datasource",
		Value:   "ci.sqlite",
	},
	&cli.BoolFlag{
		Name:  "open",
		Usage: "allow anyone to sign up",
	},
}
