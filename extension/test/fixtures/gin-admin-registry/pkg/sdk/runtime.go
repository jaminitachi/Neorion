package sdk

import (
	"net/http"
	"sync"
)

var (
	mux    sync.RWMutex
	engine http.Handler
)

type application struct{}

var Runtime = application{}

func (application) SetEngine(h http.Handler) {
	mux.Lock()
	defer mux.Unlock()
	engine = h
}

func (application) GetEngine() http.Handler {
	mux.RLock()
	defer mux.RUnlock()
	return load()
}

func load() http.Handler {
	return engine
}
