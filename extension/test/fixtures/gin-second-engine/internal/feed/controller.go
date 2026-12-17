package feed

import (
	"net/http"

	"github.com/gin-gonic/gin"
)

type feedControllerConfig struct {
	feedPath          string
	feedJsonPath      string
	jsonEnabled       bool
	page              FeedPage
	rateLimiter       *rateLimiter
	trustedProxyCIDRs string
}

// FeedPage holds presentation settings of the feed pages.
type FeedPage struct {
	Title   string
	Updates int
}

type FeedControllerOption func(*feedControllerConfig)

func WithFeedPath(value string) FeedControllerOption {
	return func(config *feedControllerConfig) { config.feedPath = value }
}

func WithFeedJsonPath(value string) FeedControllerOption {
	return func(config *feedControllerConfig) { config.feedJsonPath = value }
}

func WithFeedJsonEnabled(value bool) FeedControllerOption {
	return func(config *feedControllerConfig) { config.jsonEnabled = value }
}

func WithFeedPage(value FeedPage) FeedControllerOption {
	return func(config *feedControllerConfig) { config.page = value }
}

func WithFeedRateLimit(l *rateLimiter, t string) FeedControllerOption {
	return func(config *feedControllerConfig) {
		config.rateLimiter = l
		config.trustedProxyCIDRs = t
	}
}

func defaultFeedControllerConfig() feedControllerConfig {
	return feedControllerConfig{
		feedPath:     "/feed/",
		feedJsonPath: "/json/",
		page:         FeedPage{Title: "Feed", Updates: 12},
	}
}

type FeedController struct {
	service           *FeedService
	feedPath          string
	feedJsonPath      string
	jsonEnabled       bool
	page              FeedPage
	rateLimiter       *rateLimiter
	trustedProxyCIDRs string
}

func NewFeedController(g *gin.RouterGroup, options ...FeedControllerOption) *FeedController {
	config := defaultFeedControllerConfig()
	for _, option := range options {
		option(&config)
	}
	svc := NewFeedService(config.page.Title, config.page.Updates)
	a := &FeedController{
		service:           svc,
		feedPath:          config.feedPath,
		feedJsonPath:      config.feedJsonPath,
		jsonEnabled:       config.jsonEnabled,
		page:              config.page,
		rateLimiter:       config.rateLimiter,
		trustedProxyCIDRs: config.trustedProxyCIDRs,
	}
	a.initRouter(g)
	return a
}

func (a *FeedController) initRouter(g *gin.RouterGroup) {
	// Static assets mount on the engine outside this group.
	g.Use(feedRateLimitGuard(a.rateLimiter, a.trustedProxyCIDRs))
	gLink := g.Group(a.feedPath, setNoCacheHeaders)
	gLink.GET(":id", a.links)
	gLink.HEAD(":id", a.links)
	gLink.GET(":id/status", a.status)
	if a.jsonEnabled {
		gJson := g.Group(a.feedJsonPath, setNoCacheHeaders)
		gJson.GET(":id", a.jsons)
	}
}

func setNoCacheHeaders(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	c.Next()
}

func (a *FeedController) links(c *gin.Context) {
	c.String(http.StatusOK, a.service.Render(c.Param("id")))
}
func (a *FeedController) status(c *gin.Context) { c.Status(http.StatusOK) }
func (a *FeedController) jsons(c *gin.Context)  { c.JSON(http.StatusOK, gin.H{"id": c.Param("id")}) }
