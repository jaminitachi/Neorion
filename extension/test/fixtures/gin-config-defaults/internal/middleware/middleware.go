package middleware

import "github.com/gin-gonic/gin"

func AccessLog() gin.HandlerFunc { return func(c *gin.Context) { c.Next() } }
func Debug() gin.HandlerFunc     { return func(c *gin.Context) { c.Next() } }
func RateLimit(c *gin.Context)   { c.Next() }
func Profile(c *gin.Context)     { c.Next() }
func Secure(c *gin.Context)      { c.Next() }
