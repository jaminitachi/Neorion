package middleware

import "github.com/gin-gonic/gin"

func ForceHTTPS() gin.HandlerFunc { return func(c *gin.Context) { c.Next() } }
func Cors() gin.HandlerFunc       { return func(c *gin.Context) { c.Next() } }
func RequestID() gin.HandlerFunc  { return func(c *gin.Context) { c.Next() } }
func DebugLog(c *gin.Context)     { c.Next() }
func Trace(c *gin.Context)        { c.Next() }
