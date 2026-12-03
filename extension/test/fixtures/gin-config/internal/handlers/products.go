package handlers

import "github.com/gin-gonic/gin"

func ListProducts(c *gin.Context) { c.JSON(200, []string{}) }
func Vars(c *gin.Context)         { c.JSON(200, gin.H{}) }
func Health(c *gin.Context)       { c.Status(204) }
