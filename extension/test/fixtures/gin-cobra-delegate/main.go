package main

import (
	"github.com/gin-gonic/gin"
	"github.com/spf13/cobra"
)

type Command struct{ start func() error }

func (c *Command) RunE(_ *cobra.Command, _ []string) error {
	return c.start()
}

func serve(mw ...gin.HandlerFunc) error {
	r := gin.New()
	r.Use(gin.Recovery())
	r.Use(mw...)
	r.GET("/health", func(c *gin.Context) { c.Status(204) })
	return r.Run("127.0.0.1:38167")
}

func main() {
	production := &Command{start: func() error {
		return serve(gin.BasicAuth(gin.Accounts{"local": "test"}))
	}}
	root := &cobra.Command{Use: "service", RunE: production.RunE}
	root.AddCommand(&cobra.Command{Use: "dev", RunE: func(_ *cobra.Command, _ []string) error {
		return serve()
	}})
	_ = root.Execute()
}
