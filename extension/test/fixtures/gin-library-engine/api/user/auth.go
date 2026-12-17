package user

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"example.com/app/middleware"
)

func InitAuthRouter(root *gin.RouterGroup) {
	root.POST("/login", middleware.EncryptedParams(), Login)
}

func Login(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"token": ""})
}
