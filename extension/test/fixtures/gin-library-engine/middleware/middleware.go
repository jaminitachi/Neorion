package middleware

import (
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
)

func UnixPeerAddr() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func ScopedBodyLimit() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func CORS() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func IPWhiteList() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

func EncryptedParams() gin.HandlerFunc {
	return func(c *gin.Context) { c.Next() }
}

// LargeUploads lifts the body limit for upload paths before Gin sees the request.
func LargeUploads(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasPrefix(req.URL.Path, "/api/upload") {
			req.Header.Set("X-Large-Upload", "1")
		}
		next.ServeHTTP(w, req)
	})
}
