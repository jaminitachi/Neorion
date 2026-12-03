package middleware

import (
	"github.com/gin-gonic/gin"
	"github.com/spf13/cobra"

	"example.com/ciserver/server/store"
)

func Logger(timeFormat string, utc bool) gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func Version(c *gin.Context) {
	c.Header("X-CI-Version", "1.0.0")
	c.Next()
}

func Config(cmd *cobra.Command) gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func Store(s *store.Store) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Set("store", s)
		c.Next()
	}
}
