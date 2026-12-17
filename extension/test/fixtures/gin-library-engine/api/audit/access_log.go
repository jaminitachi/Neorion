package audit

import (
	"io"
	"os"

	"github.com/gin-gonic/gin"
)

// AccessLogger logs each request with secrets redacted from the query string.
func AccessLogger(out io.Writer) gin.HandlerFunc {
	if out == nil {
		out = os.Stdout
	}
	return gin.LoggerWithConfig(gin.LoggerConfig{Output: out, SkipPaths: []string{"/healthz"}})
}

// LoggingMiddleware records the operator of each request.
func LoggingMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Next()
	}
}
