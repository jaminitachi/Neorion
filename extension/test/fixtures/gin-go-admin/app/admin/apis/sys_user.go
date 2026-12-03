package apis

import (
	"github.com/gin-gonic/gin"
	"github.com/go-admin-team/go-admin-core/sdk/api"
)

type SysUser struct{ api.Api }
type SysDept struct{ api.Api }

func (e SysUser) GetPage(c *gin.Context) { c.JSON(200, nil) }
func (e SysUser) Get(c *gin.Context)     { c.JSON(200, nil) }
func (e SysUser) Insert(c *gin.Context)  { c.JSON(200, nil) }
func (e SysDept) Get2Tree(c *gin.Context) { c.JSON(200, nil) }
