package middleware

import (
	"github.com/gin-gonic/gin"
)

func Sentinel() gin.HandlerFunc                 { return func(c *gin.Context) { c.Next() } }
func RequestId(trafficKey string) gin.HandlerFunc { return func(c *gin.Context) { c.Next() } }
func DemoEvn() gin.HandlerFunc                  { return func(c *gin.Context) { c.Next() } }
func WithContextDb(c *gin.Context)              { c.Next() }
func LoggerToFile() gin.HandlerFunc             { return func(c *gin.Context) { c.Next() } }
func CustomError(c *gin.Context)                { c.Next() }
func NoCache(c *gin.Context)                    { c.Next() }
func Options(c *gin.Context)                    { c.Next() }
func Secure(c *gin.Context)                     { c.Next() }
func AuthCheckRole() gin.HandlerFunc            { return func(c *gin.Context) { c.Next() } }
