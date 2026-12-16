package locale

import "github.com/gin-gonic/gin"

func LocalizerMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Set("lang", c.GetHeader("Accept-Language"))
		c.Next()
	}
}
