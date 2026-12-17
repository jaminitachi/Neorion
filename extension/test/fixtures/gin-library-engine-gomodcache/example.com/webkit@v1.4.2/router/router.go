package router

import (
	"net/http"

	"github.com/gin-gonic/gin"
)

var r *gin.Engine

func Init() {
	r = gin.New()

	r.Use(recovery())

	r.Use(limitRequestBody())

	r.Use(gin.Logger())
	r.NoRoute(func(c *gin.Context) { c.JSON(http.StatusNotFound, gin.H{"message": "not found"}) })
}

func GetEngine() *gin.Engine { return r }
