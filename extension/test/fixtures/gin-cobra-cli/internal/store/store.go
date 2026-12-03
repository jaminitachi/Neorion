package store

import "sync"

type Store struct {
	dsn   string
	mu    sync.Mutex
	items []string
}

func Open(dsn string) *Store {
	s := &Store{dsn: dsn}
	s.Start()
	return s
}

func (s *Store) Start() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.items = append(s.items, "seed")
}

func (s *Store) Run(query string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return nil
}

func (s *Store) Items() []string { return s.items }

func (s *Store) ValidToken(token string) bool { return token != "" }

func (s *Store) Close() error { return nil }
