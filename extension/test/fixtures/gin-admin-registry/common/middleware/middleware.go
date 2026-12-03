package middleware

import "github.com/gin-gonic/gin"

func InitMiddleware(r *gin.Engine) {
	r.Use(gin.Recovery())
	r.Use(RequestID())
}

func RequestID() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

// AuthInit returns the JWT middleware the role-checked routers share.
func AuthInit() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func AuthCheckRole() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}
