package main

// Runtime check only: Neorion skips _test.go files. Runs `app server` with a fake listener and records the handler
// order of two requests.
import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"example.org/indirect/cmd"
	"example.org/indirect/cmd/api"
	"example.org/indirect/trace"
)

func TestHandlerOrder(t *testing.T) {
	api.Serve = func(srv *http.Server) error {
		fmt.Printf("hooks before serve: %s\n", strings.Join(trace.LOG, " > "))
		for _, target := range []string{"/api/v1/sys-api/list", "/api/v1/sys-user/7"} {
			trace.LOG = trace.LOG[:0]
			srv.Handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", target, nil))
			fmt.Printf("GET %s: %s\n", target, strings.Join(trace.LOG, " > "))
		}
		return nil
	}
	os.Args = []string{"app", "server"}
	cmd.Execute()
	fmt.Printf("hooks after serve: %s\n", strings.Join(trace.LOG[len(trace.LOG)-1:], " > "))
}
