package middleware

import (
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
)

func DatabaseWork(begin func() func()) gin.HandlerFunc {
	return func(c *gin.Context) {
		done := begin()
		defer done()
		c.Next()
	}
}

func DomainValidatorMiddleware(domain string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !strings.EqualFold(strings.Split(c.Request.Host, ":")[0], domain) {
			c.AbortWithStatus(http.StatusForbidden)
			return
		}
		c.Next()
	}
}
