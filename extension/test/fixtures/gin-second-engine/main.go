package main

import (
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

func watchStoreLease(watch chan struct{}, lease *store.Lease) {
	<-watch
	lease.Release()
}

func restartOnSignal(sig chan os.Signal, restart func() error) {
	for range sig {
		if err := restart(); err != nil {
			log.Println(err)
		}
	}
}

func runServer() {
	log.Println("starting")
	var user, pass string
	lease, err := openStore(func(db *gorm.DB) error {
		if err := recoverPendingRestore(db); err != nil {
			return err
		}
		user, pass, err = store.EnsureFirstUser()
		return err
	})
	if err != nil {
		log.Fatalf("open store: %v", err)
	}
	defer closeStore(lease)
	log.Println(user, pass)
	watch := make(chan struct{})
	if store.IsPostgres() {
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

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGHUP)
	var nextFeed *feed.Server
	restartOnSignal(sig, func() error {
		if nextFeed != nil {
			_ = nextFeed.Stop()
		}
		nextFeed = feed.NewServer()
		return nextFeed.Start()
	})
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
