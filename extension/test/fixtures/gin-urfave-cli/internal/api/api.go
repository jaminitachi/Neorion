package api

import (
	"net/http"

	"example.com/relay/internal/settings"
	"github.com/gin-gonic/gin"
)

type API struct {
	cfg settings.Settings
}

func New(cfg settings.Settings) *API { return &API{cfg: cfg} }

func (a *API) Run() error {
	return a.routes().Run(a.cfg.Addr)
}

func (a *API) routes() *gin.Engine {
	r := gin.New()
	r.Use(gin.Recovery(), requestLog())
	hooks := r.Group("/hooks", verify(a.cfg.Secret))
	hooks.POST("/:source", a.receive)
	r.GET("/status", a.status)
	return r
}

func requestLog() gin.HandlerFunc { return gin.Logger() }

func verify(secret string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.GetHeader("X-Signature") != secret {
			c.AbortWithStatus(http.StatusUnauthorized)
		}
	}
}

func (a *API) receive(c *gin.Context) { c.Status(http.StatusAccepted) }

func (a *API) status(c *gin.Context) { c.String(http.StatusOK, "ok") }
