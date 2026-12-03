package common

import (
	"example.com/fleet/internal/router"
	"github.com/gin-gonic/gin"
)

func NewEngine(name string) *gin.Engine {
	e := gin.New()
	e.Use(gin.Recovery())
	rt := &router.Router{Name: name}
	rt.Register(e)
	return e
}
