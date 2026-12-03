package middleware

import (
	"net/http"
	"strconv"
	"time"

	"example.com/fleetctl/internal/store"
	"github.com/gin-gonic/gin"
)

func RequestID() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Header("X-Request-Id", strconv.FormatInt(time.Now().UnixNano(), 36))
		c.Next()
	}
}

func Auth(st *store.Store) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !st.ValidToken(c.GetHeader("Authorization")) {
			c.AbortWithStatus(http.StatusUnauthorized)
			return
		}
		c.Next()
	}
}

func RequireRole(role string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.GetHeader("X-Role") != role {
			c.AbortWithStatus(http.StatusForbidden)
			return
		}
		c.Next()
	}
}

func RateLimit(perMinute int) gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func Audit(c *gin.Context) {
	c.Next()
}
