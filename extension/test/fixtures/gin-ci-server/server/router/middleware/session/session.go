package session

import "github.com/gin-gonic/gin"

func SetUser() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func MustUser() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func MustAdmin() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func SetRepo() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func SetPerm() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func MustRepoAdmin() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func MustPull(c *gin.Context) { c.Next() }

func MustPush(c *gin.Context) { c.Next() }
