package store

type Store struct{ dsn string }

func New(dsn string) (*Store, error) {
	return &Store{dsn: dsn}, nil
}
