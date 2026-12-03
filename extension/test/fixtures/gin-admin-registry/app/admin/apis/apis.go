package apis

import "github.com/gin-gonic/gin"

func Ping(c *gin.Context)  { c.String(200, "ok") }
func Login(c *gin.Context) {}

type SysUser struct{}

func (SysUser) GetPage(c *gin.Context) {}
func (SysUser) Get(c *gin.Context)     {}
func (SysUser) Insert(c *gin.Context)  {}
func (SysUser) Delete(c *gin.Context)  {}

type SysApi struct{}

func (SysApi) GetPage(c *gin.Context) {}
func (SysApi) Update(c *gin.Context)  {}
