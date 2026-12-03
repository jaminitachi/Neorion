package token

import "github.com/gin-gonic/gin"

func Refresh(c *gin.Context) { c.Next() }
