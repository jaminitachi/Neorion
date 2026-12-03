package router

import (
	"github.com/gin-gonic/gin"

	"example.com/ciserver/server/api"
	"example.com/ciserver/server/router/middleware/session"
)

func apiRoutes(e *gin.RouterGroup) {
	apiBase := e.Group("/api")
	{
		user := apiBase.Group("/user")
		{
			user.Use(session.MustUser())
			user.GET("", api.GetSelf)
			user.GET("/repos", api.GetRepos)
			user.POST("/token", api.PostToken)
		}

		apiBase.GET("/signature/public-key", session.MustUser(), api.GetSignaturePublicKey)

		repoBase := apiBase.Group("/repos/:repo_id")
		{
			repoBase.Use(session.SetRepo())
			repoBase.Use(session.SetPerm())

			repoBase.GET("/pipelines", session.MustPull, api.GetPipelines)
			repoBase.POST("/pipelines", session.MustPush, api.CreatePipeline)
			repoBase.DELETE("/pipelines/:number", session.MustRepoAdmin(), api.DeletePipeline)
		}

		admin := apiBase.Group("/admin")
		{
			admin.Use(session.MustAdmin())
			admin.GET("/users", api.GetUsers)
		}
	}
}
