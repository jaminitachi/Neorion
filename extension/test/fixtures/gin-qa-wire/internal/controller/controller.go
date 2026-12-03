package controller

import (
	"github.com/gin-gonic/gin"
	"github.com/google/wire"

	"example.com/qa/internal/service"
)

var ProviderSetController = wire.NewSet(NewQuestionController, NewUserController, NewAdminController)

type QuestionController struct {
	questionService *service.QuestionService
}

func NewQuestionController(questionService *service.QuestionService) *QuestionController {
	return &QuestionController{questionService: questionService}
}

func (qc *QuestionController) GetQuestion(ctx *gin.Context)    {}
func (qc *QuestionController) QuestionPage(ctx *gin.Context)   {}
func (qc *QuestionController) AddQuestion(ctx *gin.Context)    {}
func (qc *QuestionController) UpdateQuestion(ctx *gin.Context) {}
func (qc *QuestionController) RemoveQuestion(ctx *gin.Context) {}

type UserController struct {
	userService *service.UserService
}

func NewUserController(userService *service.UserService) *UserController {
	return &UserController{userService: userService}
}

func (uc *UserController) UserEmailLogin(ctx *gin.Context)             {}
func (uc *UserController) UserRegisterByEmail(ctx *gin.Context)        {}
func (uc *UserController) GetUserInfoByUserID(ctx *gin.Context)        {}
func (uc *UserController) GetOtherUserInfoByUsername(ctx *gin.Context) {}
func (uc *UserController) UserModifyInfo(ctx *gin.Context)             {}

type AdminController struct {
	userService *service.UserService
}

func NewAdminController(userService *service.UserService) *AdminController {
	return &AdminController{userService: userService}
}

func (ac *AdminController) GetUserPage(ctx *gin.Context)      {}
func (ac *AdminController) UpdateUserStatus(ctx *gin.Context) {}
