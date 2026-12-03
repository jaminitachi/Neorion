package middleware

import "github.com/gin-gonic/gin"

func Gzip() gin.HandlerFunc      { return func(c *gin.Context) { c.Next() } }
func Secure() gin.HandlerFunc    { return func(c *gin.Context) { c.Next() } }
func RequestID() gin.HandlerFunc { return func(c *gin.Context) { c.Next() } }
func Trace(c *gin.Context)       { c.Next() }
func Metrics(c *gin.Context)     { c.Next() }
