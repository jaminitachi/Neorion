package httpapi

import (
	"context"
	"net/http"
	"os"
	"os/signal"
	"time"

	"example.com/fleetctl/internal/config"
	"example.com/fleetctl/internal/store"
	"github.com/gin-gonic/gin"
)

type Server struct {
	cfg    config.Config
	store  *store.Store
	engine *gin.Engine
	http   *http.Server
}

func NewServer(cfg config.Config) *Server {
	return &Server{cfg: cfg, store: store.Open(cfg.DSN)}
}

// Start builds the router and serves it until a signal arrives.
func (s *Server) Start() error {
	s.engine = s.router()
	s.http = &http.Server{Addr: s.cfg.Addr, Handler: s.engine}
	go s.shutdownOnSignal()
	return s.http.ListenAndServe()
}

func (s *Server) shutdownOnSignal() {
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, os.Interrupt)
	<-quit
	s.Stop()
}

func (s *Server) Stop() error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	defer s.store.Close()
	return s.http.Shutdown(ctx)
}
