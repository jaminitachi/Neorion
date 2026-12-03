package middleware

import (
	"time"

	jwt "github.com/go-admin-team/go-admin-core/sdk/pkg/jwtauth"
)

func AuthInit() (*jwt.GinJWTMiddleware, error) {
	return jwt.New(&jwt.GinJWTMiddleware{
		Realm:      "test zone",
		Timeout:    time.Hour,
		MaxRefresh: time.Hour,
	})
}
