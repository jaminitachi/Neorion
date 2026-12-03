package common

import (
	"example.org/indirect/trace"
	"github.com/gin-gonic/gin"
)

func RequestId() gin.HandlerFunc  { return trace.Layer("RequestId") }
func Cors() gin.HandlerFunc       { return trace.Layer("Cors") }
func Audit() gin.HandlerFunc      { return trace.Layer("Audit") }
func AuthCheckRole() gin.HandlerFunc { return trace.Layer("AuthCheckRole") }

func InitMiddleware(r *gin.Engine) {
	r.Use(Cors())
}
