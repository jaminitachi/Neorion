package server

import (
	"example.org/settings/internal/service"
	"github.com/gin-gonic/gin"
)

type Server struct {
	config   *service.ConfigService
	exportOn bool
}

func New(config *service.ConfigService) *Server {
	s := &Server{config: config}
	s.exportOn, _ = config.GetExportEnabled()
	return s
}

func HostCheck(host string) gin.HandlerFunc { return func(c *gin.Context) { c.Next() } }
func Audit(c *gin.Context)                  { c.Next() }
func Export(c *gin.Context)                 { c.Status(200) }
func Show(c *gin.Context)                   { c.Status(200) }

func (s *Server) Router() *gin.Engine {
	r := gin.New()
	host, _ := s.config.GetAllowedHost()
	if host != "" {
		r.Use(HostCheck(host))
	}
	if audit, _ := s.config.GetAuditEnabled(); audit {
		r.Use(Audit)
	}
	g := r.Group("/api")
	g.GET("/:kind/:id", Show)
	if s.exportOn {
		g.GET("/export/:id", Export)
	}
	return r
}
