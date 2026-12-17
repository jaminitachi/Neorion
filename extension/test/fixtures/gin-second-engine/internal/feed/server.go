package feed

import (
	"context"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"strings"

	"example.org/twoengines/internal/locale"
	"example.org/twoengines/internal/logger"
	"example.org/twoengines/internal/middleware"
	"example.org/twoengines/internal/panel/service"
	"github.com/gin-gonic/gin"
)

var distFS fs.FS

func SetDistFS(dist fs.FS) { distFS = dist }

type Server struct {
	httpServer     *http.Server
	listener       net.Listener
	feed           *FeedController
	settingService service.SettingService
	ctx            context.Context
	cancel         context.CancelFunc
}

func NewServer() *Server {
	ctx, cancel := context.WithCancel(context.Background())
	return &Server{ctx: ctx, cancel: cancel}
}

func (s *Server) initRouter() (*gin.Engine, error) {
	gin.DefaultWriter = io.Discard
	gin.DefaultErrorWriter = io.Discard
	gin.SetMode(gin.ReleaseMode)

	engine := gin.Default()
	engine.Use(middleware.DatabaseWork(service.BeginDatabaseWork))

	feedDomain, err := s.settingService.GetFeedDomain()
	if err != nil {
		return nil, err
	}
	if feedDomain != "" {
		engine.Use(middleware.DomainValidatorMiddleware(feedDomain))
	}

	LinksPath, err := s.settingService.GetFeedPath()
	if err != nil {
		return nil, err
	}
	JsonPath, err := s.settingService.GetFeedJsonPath()
	if err != nil {
		return nil, err
	}
	jsonEnable, err := s.settingService.GetFeedJsonEnable()
	if err != nil {
		return nil, err
	}
	showInfo, err := s.settingService.GetFeedShowInfo()
	if err != nil {
		showInfo = false
	}
	var page FeedPage
	page.Title, _ = s.settingService.GetFeedTitle()
	page.Updates, _ = s.settingService.GetFeedUpdates()
	if showInfo {
		page.Title += " (info)"
	}

	basePath := LinksPath
	if basePath != "/" && !strings.HasSuffix(basePath, "/") {
		basePath += "/"
	}
	engine.Use(func(c *gin.Context) {
		c.Set("base_path", basePath)
	})

	rateLimitEnable, err := s.settingService.GetFeedRateLimitEnable()
	if err != nil {
		return nil, err
	}
	var limiter *rateLimiter
	trusted := service.DefaultTrustedProxyCIDRs
	if rateLimitEnable {
		limiter = newRateLimiter(60, trusted)
	}

	engine.Use(locale.LocalizerMiddleware())

	var linksPathForAssets string
	if LinksPath == "/" {
		linksPathForAssets = "/assets"
	} else {
		linksPathForAssets = strings.TrimRight(LinksPath, "/") + "/assets"
	}
	var assetsFS http.FileSystem
	if _, err := os.Stat("internal/panel/dist/assets"); err == nil {
		assetsFS = http.FS(os.DirFS("internal/panel/dist/assets"))
	} else if sub, err := fs.Sub(distFS, "dist/assets"); err == nil {
		assetsFS = http.FS(sub)
	} else {
		logger.Error("feed assets unavailable:", err)
	}
	if assetsFS != nil {
		engine.StaticFS("/assets", assetsFS)
		if linksPathForAssets != "/assets" {
			engine.StaticFS(linksPathForAssets, assetsFS)
		}
		if LinksPath != "/" {
			prefix := strings.TrimRight(LinksPath, "/")
			engine.Use(func(c *gin.Context) {
				path := c.Request.URL.Path
				if strings.HasPrefix(path, prefix) && strings.Contains(path, "/assets/") {
					c.FileFromFS(strings.TrimPrefix(path, prefix+"/assets"), assetsFS)
					c.Abort()
					return
				}
				c.Next()
			})
		}
	}

	g := engine.Group("/")
	s.feed = NewFeedController(g,
		WithFeedPath(LinksPath),
		WithFeedJsonPath(JsonPath),
		WithFeedJsonEnabled(jsonEnable),
		WithFeedPage(page),
		WithFeedRateLimit(limiter, trusted),
	)
	return engine, nil
}

func (s *Server) Start() (err error) {
	defer func() {
		if err != nil {
			_ = s.Stop()
		}
	}()
	enable, err := s.settingService.GetFeedEnable()
	if err != nil {
		return err
	}
	if !enable {
		return nil
	}
	engine, err := s.initRouter()
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", ":2096")
	if err != nil {
		return err
	}
	s.listener = listener
	s.httpServer = &http.Server{Handler: engine}
	go func() {
		_ = s.httpServer.Serve(listener)
	}()
	return nil
}

func (s *Server) Stop() error {
	s.cancel()
	if s.httpServer != nil {
		return s.httpServer.Close()
	}
	return nil
}
