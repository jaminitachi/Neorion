package handlers

import "github.com/gin-gonic/gin"

func ListProducts(c *gin.Context) { c.JSON(200, []string{}) }
