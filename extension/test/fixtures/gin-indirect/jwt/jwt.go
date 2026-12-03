package jwt

import (
	"example.org/indirect/trace"
	"github.com/gin-gonic/gin"
)

type GinJWTMiddleware struct{ Realm string }

func New(realm string) *GinJWTMiddleware { return &GinJWTMiddleware{Realm: realm} }

func (mw *GinJWTMiddleware) MiddlewareFunc() gin.HandlerFunc { return trace.Layer("JWT") }
