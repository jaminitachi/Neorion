package consumer

import (
	"context"
	"sync"
	"time"

	"example.com/relay/internal/settings"
)

type Consumer struct {
	cfg  settings.Settings
	once sync.Once
	jobs chan string
}

func New(cfg settings.Settings) *Consumer { return &Consumer{cfg: cfg, jobs: make(chan string)} }

func (c *Consumer) Run(ctx context.Context) error {
	c.once.Do(func() { go c.drain(ctx) })
	t := time.AfterFunc(time.Second, func() { c.Run(ctx) })
	defer t.Stop()
	<-ctx.Done()
	return nil
}

func (c *Consumer) drain(ctx context.Context) {
	for {
		select {
		case job := <-c.jobs:
			c.forward(job)
		case <-ctx.Done():
			return
		}
	}
}

func (c *Consumer) forward(job string) { _ = job }
