package httpapi

import (
	"example.com/fleetctl/internal/httpapi/handlers"
	"example.com/fleetctl/internal/httpapi/middleware"
	"github.com/gin-contrib/cors"
	"github.com/gin-gonic/gin"
)

func (s *Server) router() *gin.Engine {
	r := gin.Default()
	r.Use(cors.New(cors.Config{AllowOrigins: s.cfg.CORSOrigins}))
	r.Use(middleware.RequestID())

	h := handlers.New(s.store)
	r.GET("/healthz", h.Health)
	r.GET("/v2/items", middleware.RateLimit(100), middleware.Audit, h.ListItemsV2)

	api := r.Group("/api")
	api.Use(middleware.Auth(s.store))
	{
		v1 := api.Group("/v1")
		v1.GET("/items", h.ListItems)
		v1.POST("/items", middleware.RequireRole("admin"), h.CreateItem)
		v1.DELETE("/items/:id", middleware.RequireRole("admin"), middleware.Audit, h.DeleteItem)
	}
	return r
}
