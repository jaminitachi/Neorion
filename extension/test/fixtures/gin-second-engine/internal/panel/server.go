package panel

import (
	"embed"
	"net/http"

	"example.org/twoengines/internal/locale"
	"example.org/twoengines/internal/logger"
	"example.org/twoengines/internal/middleware"
	"example.org/twoengines/internal/panel/service"
	"example.org/twoengines/internal/store"
	"github.com/gin-gonic/gin"
)

var distFS embed.FS

func EmbeddedDist() embed.FS { return distFS }

type LinkProvider interface{ Link(id string) string }

type Server struct {
	httpServer     *http.Server
	provider       LinkProvider
	settingService service.SettingService
}

func NewServer(provider LinkProvider) *Server { return &Server{provider: provider} }

func (s *Server) login(c *gin.Context)  { c.Status(http.StatusOK) }
func (s *Server) status(c *gin.Context) { c.Status(http.StatusOK) }

func (s *Server) initRouter() (*gin.Engine, error) {
	gin.SetMode(gin.ReleaseMode)
	engine := gin.Default()
	engine.Use(middleware.DatabaseWork(service.BeginDatabaseWork))

	panelDomain, err := s.settingService.GetPanelDomain()
	if err != nil {
		return nil, err
	}
	if panelDomain != "" {
		engine.Use(middleware.DomainValidatorMiddleware(panelDomain))
	}
	engine.Use(locale.LocalizerMiddleware())

	engine.POST("/login", s.login)
	g := engine.Group("/panel")
	g.GET("/status", s.status)
	return engine, nil
}

func (s *Server) start(listen, secure bool) error {
	engine, err := s.initRouter()
	if err != nil {
		return err
	}
	s.httpServer = &http.Server{Addr: ":2053", Handler: engine}
	if listen {
		go func() { _ = s.httpServer.ListenAndServe() }()
	}
	s.startTask()
	return nil
}

// startTask runs the maintenance jobs the panel schedules once it serves.
func (s *Server) startTask() {
	if err := store.RunMaintenance(); err != nil {
		logger.Error("maintenance:", err)
	}
}

func (s *Server) Start() error { return s.start(true, true) }

func (s *Server) Stop() error {
	if s.httpServer == nil {
		return nil
	}
	return s.httpServer.Close()
}
