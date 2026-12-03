package api

import "example.org/indirect/router"

func init() {
	AppRouters = append(AppRouters, router.InitRouter)
}
