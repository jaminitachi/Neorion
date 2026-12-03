package middleware

import (
	"github.com/gin-gonic/gin"
	"github.com/google/wire"

	"example.com/qa/internal/service"
)

var ProviderSetMiddleware = wire.NewSet(NewAuthUserMiddleware)

// AuthUserMiddleware reads the session of the request.
type AuthUserMiddleware struct {
	userService *service.UserService
}

func NewAuthUserMiddleware(userService *service.UserService) *AuthUserMiddleware {
	return &AuthUserMiddleware{userService: userService}
}

func (am *AuthUserMiddleware) Auth() gin.HandlerFunc {
	return func(ctx *gin.Context) { ctx.Next() }
}

func (am *AuthUserMiddleware) EjectUserBySiteInfo() gin.HandlerFunc {
	return func(ctx *gin.Context) { ctx.Next() }
}

func (am *AuthUserMiddleware) MustAuthAndAccountAvailable() gin.HandlerFunc {
	return func(ctx *gin.Context) { ctx.Next() }
}

func (am *AuthUserMiddleware) MustAuthWithoutAccountAvailable() gin.HandlerFunc {
	return func(ctx *gin.Context) { ctx.Next() }
}

func (am *AuthUserMiddleware) AdminAuth() gin.HandlerFunc {
	return func(ctx *gin.Context) { ctx.Next() }
}

func (am *AuthUserMiddleware) VisitAuth() gin.HandlerFunc {
	return func(ctx *gin.Context) { ctx.Next() }
}

func ExtractAndSetAcceptLanguage(ctx *gin.Context) {
	ctx.Next()
}
