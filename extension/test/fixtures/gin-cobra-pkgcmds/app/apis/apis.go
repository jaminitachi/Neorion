package apis

import "github.com/gin-gonic/gin"

func Health(c *gin.Context) { c.String(200, "ok") }

type User struct{}

func (User) GetPage(c *gin.Context) {}
func (User) Get(c *gin.Context)     {}
func (User) Insert(c *gin.Context)  {}

type Role struct{}

func (Role) GetPage(c *gin.Context) {}
func (Role) Delete(c *gin.Context)  {}

type Post struct{}

func (Post) GetPage(c *gin.Context) {}
