package main

import (
	"errors"
	"os"
	"strings"

	"github.com/gin-gonic/gin"
)

var LOG []string

const verbose = false

type Config struct {
	Debug bool
	Mode  string
}

func layer(name string, c *gin.Context) { LOG = append(LOG, "mw "+name); c.Next() }
func Always(c *gin.Context)             { layer("Always", c) }
func Debug(c *gin.Context)              { layer("Debug", c) }
func Verbose(c *gin.Context)            { layer("Verbose", c) }
func Late(c *gin.Context)               { layer("Late", c) }
func Optional(c *gin.Context)           { layer("Optional", c) }
func Endpoint(c *gin.Context)           { LOG = append(LOG, "handler Endpoint"); c.Status(200) }

func check(conf *Config) error {
	if conf == nil {
		return errors.New("missing config")
	}
	return nil
}

func optional(g *gin.Engine, conf *Config) {
	if !conf.Debug {
		return
	}
	g.Use(Optional)
}

func Create(conf *Config) (*gin.Engine, error) {
	g := gin.New()
	g.Use(Always)
	if conf.Debug {
		g.Use(Debug)
	}
	if verbose {
		g.Use(Verbose)
	}
	if err := check(conf); err != nil {
		return nil, err
	}
	g.Use(Late)
	g.GET("/health", Endpoint)
	if conf.Mode == "extra" {
		g.GET("/extra", Endpoint)
	}
	optional(g, conf)
	g.GET("/after", Endpoint)
	return g, nil
}

func l1(s string) string { return l2(s) }
func l2(s string) string { return l3(s) }
func l3(s string) string { return l4(s) }
func l4(s string) string { return l5(s) }
func l5(s string) string { return l6(s) }
func l6(s string) string { return l7(s) }
func l7(s string) string { return l8(s) }
func l8(s string) string { return strings.ToUpper(s) }

func main() {
	conf := &Config{Mode: l1("plain")}
	if len(os.Args) > 2 {
		return
	}
	g, err := Create(conf)
	if err != nil {
		panic(err)
	}
	g.Run()
}
