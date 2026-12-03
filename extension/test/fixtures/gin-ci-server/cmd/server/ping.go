package main

import (
	"fmt"
	"net/http"

	"github.com/spf13/cobra"

	"example.com/ciserver/server"
)

var pingCommand = &cobra.Command{
	Use:   "ping",
	Short: "check that a running server answers",
	RunE:  ping,
}

func ping(cmd *cobra.Command, args []string) error {
	resp, err := http.Get("http://localhost" + server.Config.Server.Addr + "/healthz")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	fmt.Println(resp.Status)
	return nil
}
