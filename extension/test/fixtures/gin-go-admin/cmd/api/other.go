package api

import "go-admin/app/other/router"

func init() {
	AppRouters = append(AppRouters, router.InitRouter)
}
