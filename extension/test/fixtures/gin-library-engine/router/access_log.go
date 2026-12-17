package router

import (
	"reflect"
	"runtime"
	"strings"

	"github.com/gin-gonic/gin"

	"example.com/app/api/audit"
)

const ginLoggerFuncPrefix = "github.com/gin-gonic/gin.LoggerWithConfig."

// useRedactingAccessLogger swaps the library's request logger for one that redacts secrets, in place, so that it keeps
// its position in the chain.
func useRedactingAccessLogger(r *gin.Engine) bool {
	for index, handler := range r.Handlers {
		if isGinLogger(handler) {
			r.Handlers[index] = audit.AccessLogger(nil)
			return true
		}
	}
	return false
}

func isGinLogger(handler gin.HandlerFunc) bool {
	fn := runtime.FuncForPC(reflect.ValueOf(handler).Pointer())
	return fn != nil && strings.HasPrefix(fn.Name(), ginLoggerFuncPrefix)
}
