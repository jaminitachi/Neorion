package service

import (
	"github.com/google/wire"

	"example.com/qa/internal/repo"
)

var ProviderSetService = wire.NewSet(NewQuestionService, NewUserService)

type QuestionService struct {
	questionRepo *repo.QuestionRepo
	userRepo     *repo.UserRepo
}

func NewQuestionService(questionRepo *repo.QuestionRepo, userRepo *repo.UserRepo) *QuestionService {
	return &QuestionService{questionRepo: questionRepo, userRepo: userRepo}
}

type UserService struct {
	userRepo *repo.UserRepo
}

func NewUserService(userRepo *repo.UserRepo) *UserService {
	return &UserService{userRepo: userRepo}
}
