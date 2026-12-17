package main

import (
	"context"
	"flag"
	"log"
	"os"
	"os/signal"
	"syscall"

	"example.org/twoengines/internal/feed"
	"example.org/twoengines/internal/global"
	"example.org/twoengines/internal/panel"
	"example.org/twoengines/internal/store"
	"gorm.io/gorm"
)

func recoverPendingRestore(db *gorm.DB) error {
	return store.RecoverPending(db)
}

func watchStoreLease(ctx context.Context, lease *store.Lease) {
	<-ctx.Done()
	lease.Release()
}

type panelRestartPhase struct {
	name string
	run  func(context.Context) error
}

func runPanelRestart(ctx context.Context, phases []panelRestartPhase) error {
	for _, phase := range phases {
		if err := phase.run(ctx); err != nil {
			log.Printf("%s: %v", phase.name, err)
			return err
		}
	}
	return nil
}

func runServer() {
	log.Println("starting")
	var user, pass string
	lease, err := openStore(func(db *gorm.DB) error {
		if err := recoverPendingRestore(db); err != nil {
			return err
		}
		var err error
		user, pass, err = store.EnsureFirstUser()
		return err
	})
	if err != nil {
		log.Fatalf("open store: %v", err)
	}
	defer closeStore(lease)
	log.Println(user, pass)

	store.SetRuntimeLease(lease)
	defer store.SetRuntimeLease(nil)
	if store.IsPostgres() {
		watch, cancelWatch := context.WithCancel(context.Background())
		defer cancelWatch()
		go watchStoreLease(watch, lease)
	}

	server := panel.NewServer(feed.NewLinkProvider())
	global.SetPanelServer(server)
	err = server.Start()
	if err != nil {
		log.Fatalf("panel: %v", err)
	}

	feed.SetDistFS(panel.EmbeddedDist())
	feedServer := feed.NewServer()
	global.SetFeedServer(feedServer)
	err = feedServer.Start()
	if err != nil {
		log.Fatalf("feed: %v", err)
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGHUP, syscall.SIGTERM)
	for {
		sig := <-sigCh
		switch sig {
		case syscall.SIGHUP:
			var nextServer *panel.Server
			var nextFeed *feed.Server
			err := runPanelRestart(context.Background(), []panelRestartPhase{
				{"panel stop", func(context.Context) error { return server.Stop() }},
				{"feed stop", func(context.Context) error { return feedServer.Stop() }},
				{"panel startup", func(context.Context) error {
					nextServer = panel.NewServer(feed.NewLinkProvider())
					global.SetPanelServer(nextServer)
					return nextServer.Start()
				}},
				{"feed startup", func(context.Context) error {
					nextFeed = feed.NewServer()
					global.SetFeedServer(nextFeed)
					return nextFeed.Start()
				}},
			})
			if err != nil {
				log.Println("restart failed:", err)
				continue
			}
			server, feedServer = nextServer, nextFeed
		default:
			_ = server.Stop()
			_ = feedServer.Stop()
			return
		}
	}
}

func main() {
	loadEnvFile()
	if len(os.Args) < 2 {
		runServer()
		return
	}
	runCmd := flag.NewFlagSet("run", flag.ExitOnError)
	migrateCmd := flag.NewFlagSet("migrate", flag.ExitOnError)
	switch os.Args[1] {
	case "run":
		_ = runCmd.Parse(os.Args[2:])
		runServer()
	case "migrate":
		_ = migrateCmd.Parse(os.Args[2:])
		migrateOnly()
	default:
		log.Println("unknown command")
	}
}

func loadEnvFile() {
	_ = os.Setenv("APP_ENV", "production")
}
