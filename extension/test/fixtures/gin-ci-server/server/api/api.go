package api

import "github.com/gin-gonic/gin"

func HandleLogout(c *gin.Context)          {}
func Health(c *gin.Context)                {}
func GetSelf(c *gin.Context)               {}
func GetRepos(c *gin.Context)              {}
func PostToken(c *gin.Context)             {}
func GetSignaturePublicKey(c *gin.Context) {}
func GetPipelines(c *gin.Context)          {}
func CreatePipeline(c *gin.Context)        {}
func DeletePipeline(c *gin.Context)        {}
func GetUsers(c *gin.Context)              {}
