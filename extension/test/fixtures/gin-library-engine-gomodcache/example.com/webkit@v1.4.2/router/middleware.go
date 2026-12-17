package router

import (
	"log"
	"net/http"

	"github.com/gin-gonic/gin"

	"example.com/webkit/settings"
)

func recovery() gin.HandlerFunc {
	return func(c *gin.Context) {
		defer func() {
			if rec := recover(); rec != nil {
				log.Println("panic:", rec)
				c.AbortWithStatus(http.StatusInternalServerError)
			}
		}()
		c.Next()
	}
}

func limitRequestBody() gin.HandlerFunc {
	return func(c *gin.Context) {
		if limit := settings.PayloadLimit(); limit >= 0 && c.Request.ContentLength != 0 {
			c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, limit)
		}
		c.Next()
	}
}
