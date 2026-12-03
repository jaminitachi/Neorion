package scheduler

import (
	"sync"
	"time"
)

type job struct {
	every time.Duration
	run   func()
}

type Scheduler struct {
	mu   sync.Mutex
	jobs []job
	stop chan struct{}
}

func New() *Scheduler { return &Scheduler{stop: make(chan struct{})} }

func (s *Scheduler) Every(d time.Duration, fn func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.jobs = append(s.jobs, job{every: d, run: fn})
}

func (s *Scheduler) Start() error {
	for _, j := range s.jobs {
		go s.Run(j)
	}
	<-s.stop
	return nil
}

func (s *Scheduler) Run(j job) {
	ticker := time.NewTicker(j.every)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			j.run()
		case <-s.stop:
			return
		}
	}
}

func (s *Scheduler) Stop() { close(s.stop) }
