package main

import (
	"net/http"
	"net/http/httptest"

	"github.com/gin-gonic/gin"
)

func init() {
	registerOptional = func(allow func(string) bool, request func(http.Handler, string, string) *httptest.ResponseRecorder) {
		if !allow("match") {
			return
		}
		r := gin.New()
		r.Match([]string{http.MethodGet, http.MethodPatch}, "/match", HandlerMatch)
		request(r, "PATCH", "/match")
	}
}
