package repo

import (
	"database/sql"

	"github.com/google/wire"

	"example.com/qa/internal/base/server"
)

var ProviderSetRepo = wire.NewSet(NewData, NewQuestionRepo, NewUserRepo)

type Data struct {
	DB *sql.DB
}

func NewData(serverConf *server.Server) (*Data, func(), error) {
	db, err := sql.Open("sqlite3", "qa.db")
	if err != nil {
		return nil, nil, err
	}
	return &Data{DB: db}, func() { db.Close() }, nil
}

type QuestionRepo struct{ data *Data }

func NewQuestionRepo(data *Data) *QuestionRepo { return &QuestionRepo{data: data} }

type UserRepo struct{ data *Data }

func NewUserRepo(data *Data) *UserRepo { return &UserRepo{data: data} }
