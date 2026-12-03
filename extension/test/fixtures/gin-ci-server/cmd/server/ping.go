package main

import (
	"context"
	"fmt"
	"net/http"

	"github.com/urfave/cli/v3"
)

var pingCommand = &cli.Command{
	Name:   "ping",
	Usage:  "check that a running server answers",
	Action: ping,
}

func ping(ctx context.Context, c *cli.Command) error {
	resp, err := http.Get("http://localhost" + c.String("server-addr") + "/healthz")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	fmt.Println(resp.Status)
	return nil
}
