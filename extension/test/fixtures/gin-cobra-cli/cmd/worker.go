package cmd

import (
	"os"
	"os/signal"
	"sync"
	"time"

	"example.com/fleetctl/internal/config"
	"example.com/fleetctl/internal/retry"
	"example.com/fleetctl/internal/worker"
	"github.com/spf13/cobra"
	"golang.org/x/sync/errgroup"
)

var workerCmd = &cobra.Command{
	Use:   "worker",
	Short: "Process queued jobs",
	RunE:  runWorker,
}

var warmup sync.Once

func runWorker(cmd *cobra.Command, args []string) error {
	w := worker.New(config.Current())
	warmup.Do(func() { w.Warmup() })
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt)
	go func() {
		<-stop
		w.Stop()
	}()
	time.AfterFunc(time.Minute, func() { w.Flush() })
	g, ctx := errgroup.WithContext(cmd.Context())
	g.Go(func() error { return w.Run(ctx) })
	g.Go(func() error {
		return retry.Do(ctx, 5, func() error { return w.Start() })
	})
	return g.Wait()
}
