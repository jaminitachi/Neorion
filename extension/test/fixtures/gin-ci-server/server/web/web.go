package web

import "net/http"

type UI struct{ files http.FileSystem }

func New() (*UI, error) {
	return &UI{}, nil
}

func (u *UI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.WriteHeader(http.StatusOK)
}

func Config(w http.ResponseWriter, r *http.Request) {}
