package trace

import "github.com/gin-gonic/gin"

var LOG []string

func Layer(name string) gin.HandlerFunc {
	return func(c *gin.Context) { LOG = append(LOG, name); c.Next() }
}

func Hook(name string) { LOG = append(LOG, "hook "+name) }
