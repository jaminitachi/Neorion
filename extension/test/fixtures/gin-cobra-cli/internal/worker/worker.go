package worker

import (
	"context"
	"sync"
	"time"

	"example.com/fleetctl/internal/config"
	"example.com/fleetctl/internal/store"
)

type Worker struct {
	cfg     config.Config
	store   *store.Store
	queue   chan string
	wg      sync.WaitGroup
	stopped chan struct{}
}

func New(cfg config.Config) *Worker {
	return &Worker{cfg: cfg, store: store.Open(cfg.DSN), queue: make(chan string, 64), stopped: make(chan struct{})}
}

func (w *Worker) Warmup() {
	for _, item := range w.store.Items() {
		w.queue <- item
	}
}

// Start begins consuming the queue in the background.
func (w *Worker) Start() error {
	w.wg.Add(1)
	go w.loop()
	return nil
}

func (w *Worker) Run(ctx context.Context) error {
	if err := w.Start(); err != nil {
		return err
	}
	<-ctx.Done()
	return w.Stop()
}

func (w *Worker) loop() {
	defer w.wg.Done()
	for {
		select {
		case job := <-w.queue:
			w.process(job, 0)
		case <-w.stopped:
			return
		}
	}
}

func (w *Worker) process(job string, attempt int) {
	if err := w.store.Run(job); err != nil && attempt < 3 {
		time.Sleep(time.Second)
		w.process(job, attempt+1)
	}
}

func (w *Worker) Flush() {
	for len(w.queue) > 0 {
		w.process(<-w.queue, 0)
	}
}

func (w *Worker) Stop() error {
	close(w.stopped)
	w.wg.Wait()
	return w.store.Close()
}
