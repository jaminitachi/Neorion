package feed

import (
	"strconv"
	"sync"

	"github.com/gin-gonic/gin"
)

type FeedService struct {
	title   string
	updates int
}

func NewFeedService(title string, updates int) *FeedService {
	return &FeedService{title: title, updates: updates}
}

func (s *FeedService) Render(id string) string {
	return s.title + ":" + id + ":" + strconv.Itoa(s.updates)
}

type linkProvider struct{}

func NewLinkProvider() *linkProvider          { return &linkProvider{} }
func (p *linkProvider) Link(id string) string { return "/feed/" + id }

type rateLimiter struct {
	mu      sync.Mutex
	perMin  int
	trusted string
	hits    map[string]int
}

func newRateLimiter(perMin int, trusted string) *rateLimiter {
	return &rateLimiter{perMin: perMin, trusted: trusted, hits: map[string]int{}}
}

func feedRateLimitGuard(l *rateLimiter, trusted string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if l == nil {
			c.Next()
			return
		}
		l.mu.Lock()
		l.hits[c.ClientIP()]++
		over := l.hits[c.ClientIP()] > l.perMin
		l.mu.Unlock()
		if over {
			c.AbortWithStatus(429)
			return
		}
		c.Next()
	}
}
