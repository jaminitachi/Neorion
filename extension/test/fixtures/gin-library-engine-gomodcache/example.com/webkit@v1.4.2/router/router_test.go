package router

import (
	"testing"

	"github.com/gin-gonic/gin"
)

func TestInit(t *testing.T) {
	r = gin.New()
	r.Use(gin.Recovery())
	Init()
}
