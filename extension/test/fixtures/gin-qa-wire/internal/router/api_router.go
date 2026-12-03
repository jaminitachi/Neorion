package router

import (
	"github.com/gin-gonic/gin"

	"example.com/qa/internal/base/middleware"
	"example.com/qa/internal/controller"
)

type APIRouter struct {
	questionController *controller.QuestionController
	userController     *controller.UserController
	adminController    *controller.AdminController
}

func NewAPIRouter(
	questionController *controller.QuestionController,
	userController *controller.UserController,
	adminController *controller.AdminController,
) *APIRouter {
	return &APIRouter{
		questionController: questionController,
		userController:     userController,
		adminController:    adminController,
	}
}

func (a *APIRouter) RegisterMustUnAuthAPIRouter(authUserMiddleware *middleware.AuthUserMiddleware, r *gin.RouterGroup) {
	// user
	r.POST("/user/login/email", a.userController.UserEmailLogin)
	r.POST("/user/register/email", a.userController.UserRegisterByEmail)
	r.GET("/user/info", authUserMiddleware.MustAuthWithoutAccountAvailable(), a.userController.GetUserInfoByUserID)
}

func (a *APIRouter) RegisterUnAuthAPIRouter(r *gin.RouterGroup) {
	// question
	r.GET("/question/info", a.questionController.GetQuestion)
	r.GET("/question/page", a.questionController.QuestionPage)
	r.GET("/personal/user/info", a.userController.GetOtherUserInfoByUsername)
}

func (a *APIRouter) RegisterAPIRouter(r *gin.RouterGroup) {
	// question
	r.POST("/question", a.questionController.AddQuestion)
	r.PUT("/question", a.questionController.UpdateQuestion)
	r.DELETE("/question", a.questionController.RemoveQuestion)
	// user
	r.PUT("/user/info", a.userController.UserModifyInfo)
}

func (a *APIRouter) RegisterAdminAPIRouter(r *gin.RouterGroup) {
	r.GET("/users/page", a.adminController.GetUserPage)
	r.PUT("/user/status", a.adminController.UpdateUserStatus)
}
