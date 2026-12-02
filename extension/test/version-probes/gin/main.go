package main

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"

	"github.com/gin-gonic/gin"
)

func record(c *gin.Context, name string) {
	trace, _ := c.Get("_trace")
	names, _ := trace.([]string)
	c.Set("_trace", append(names, name))
}

func finish(c *gin.Context, id, method, handler string) {
	trace, _ := c.Get("_trace")
	names, _ := trace.([]string)
	path := c.Request.URL.Path
	for i, name := range names {
		fmt.Printf("CASE %s %s %s %d %s\n", id, method, path, i, name)
	}
	fmt.Printf("CASE %s HANDLER %s\n", id, handler)
	c.Status(http.StatusOK)
}

func request(engine http.Handler, method, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(method, path, nil)
	engine.ServeHTTP(rec, req)
	return rec
}

func EngineA(c *gin.Context)  { record(c, "EngineA"); c.Next() }
func EngineB(c *gin.Context)  { record(c, "EngineB"); c.Next() }
func CopyA(c *gin.Context)    { record(c, "CopyA"); c.Next() }
func CopyC(c *gin.Context)    { record(c, "CopyC"); c.Next() }
func UseA(c *gin.Context)     { record(c, "UseA"); c.Next() }
func UseB(c *gin.Context)     { record(c, "UseB"); c.Next() }
func Before(c *gin.Context)   { record(c, "Before"); c.Next() }
func WrapFalse(c *gin.Context) { record(c, "WrapFalse"); c.Next() }
func Audit(c *gin.Context)    { record(c, "Audit"); c.Next() }
func NestedBefore(c *gin.Context) { record(c, "NestedBefore"); c.Next() }
func Local(c *gin.Context)    { record(c, "Local"); c.Next() }
func M1(c *gin.Context)       { record(c, "M1"); c.Next() }
func M2(c *gin.Context)       { record(c, "M2"); c.Next() }
func NoRouteLayer(c *gin.Context) { record(c, "NoRoute"); c.Next() }

func HandlerUse(c *gin.Context)    { finish(c, "engine-use", "GET", "HandlerUse") }
func HandlerEarly(c *gin.Context)  { finish(c, "engine-early", "GET", "HandlerEarly") }
func HandlerCopy(c *gin.Context)   { finish(c, "group-copy", "GET", "HandlerCopy") }
func HandlerGroup(c *gin.Context)  { finish(c, "group-use", "GET", "HandlerGroup") }
func Endpoint(c *gin.Context)      { finish(c, "nested", "GET", "Endpoint") }
func HandlerRoute(c *gin.Context)  { finish(c, "route-mw", "GET", "HandlerRoute") }
func HandlerAny(c *gin.Context)    { finish(c, "any", "TRACE", "HandlerAny") }
func HandlerProxy(c *gin.Context)  { finish(c, "handle", "CONNECT", "HandlerProxy") }
func HandlerRoot(c *gin.Context)   { finish(c, "slash-none", "GET", "HandlerRoot") }
func HandlerSlash(c *gin.Context)  { finish(c, "slash-yes", "GET", "HandlerSlash") }
func HandlerFixed(c *gin.Context)  { finish(c, "static", "GET", "HandlerFixed") }
func HandlerParam(c *gin.Context)  { finish(c, "param", "GET", "HandlerParam") }
func HandlerCatch(c *gin.Context)  { finish(c, "catch", "GET", "HandlerCatch") }
func HandlerMissing(c *gin.Context) { finish(c, "noroute", "GET", "HandlerMissing") }
func HandlerMatch(c *gin.Context)  { finish(c, "match", "PATCH", "HandlerMatch") }



func tryRegister(id string, fn func()) {
	defer func() {
		if err := recover(); err != nil {
			fmt.Printf("PANIC_CASE %s %v\n", id, err)
		}
	}()
	fn()
}

func main() {
	gin.SetMode(gin.ReleaseMode)
	var logs bytes.Buffer
	gin.DefaultWriter = &logs
	gin.DefaultErrorWriter = &logs
	wanted := map[string]bool{}
	if raw := os.Getenv("CASES"); raw != "" {
		for _, id := range strings.Split(raw, ",") {
			wanted[id] = true
		}
	}
	allow := func(id string) bool { return len(wanted) == 0 || wanted[id] }
	defer func() {
		if err := recover(); err != nil {
			fmt.Printf("PANIC %v\n", err)
			os.Exit(2)
		}
	}()

	r := gin.New()
	r.Use(EngineA)
	r.GET("/use", HandlerUse)
	r.GET("/early", HandlerEarly)
	r.Use(EngineB)

	cpy := gin.New()
	cpy.Use(CopyA)
	copied := cpy.Group("/g")
	cpy.Use(CopyC)
	copied.GET("/x", HandlerCopy)

	u := gin.New()
	ug := u.Group("/u")
	ug.Use(UseA).Use(UseB)
	ug.GET("/x", HandlerGroup)

	n := gin.New()
	n.Use(Before)
	v := n.Group("/api/v1")
	v.Use(WrapFalse).Use(Audit)
	nested := v.Group("/nested", NestedBefore)
	nested.GET("/:id", Local, Endpoint)

	p := gin.New()
	p.RedirectTrailingSlash = false
	p.GET("/rw", M1, M2, HandlerRoute)
	p.Any("/any", HandlerAny)
	p.Handle(http.MethodConnect, "/proxy", HandlerProxy)
	v2 := p.Group("/v2")
	tryRegister("slash-none", func() { v2.GET("", HandlerRoot) })
	tryRegister("slash-yes", func() { v2.GET("/", HandlerSlash) })
	tryRegister("static", func() { v2.GET("/fixed", HandlerFixed) })
	tryRegister("param", func() { v2.GET("/:param", HandlerParam) })
	tryRegister("catch", func() { v2.GET("/files/*rest", HandlerCatch) })
	p.NoRoute(NoRouteLayer, HandlerMissing)

	d := gin.Default()
	d.GET("/panic", func(c *gin.Context) { panic("boom") })

	if registerOptional != nil {
		registerOptional(allow, request)
	}

	if allow("engine-use") {
		request(r, "GET", "/use")
	}
	if allow("engine-early") {
		request(r, "GET", "/early")
	}
	if allow("group-copy") {
		request(cpy, "GET", "/g/x")
	}
	if allow("group-use") {
		request(u, "GET", "/u/x")
	}
	if allow("nested") {
		request(n, "GET", "/api/v1/nested/7")
	}
	if allow("route-mw") {
		request(p, "GET", "/rw")
	}
	if allow("any") {
		request(p, "TRACE", "/any")
	}
	if allow("handle") {
		request(p, http.MethodConnect, "/proxy")
	}
	if allow("slash-none") || allow("slash-yes") || allow("static") || allow("param") || allow("catch") {
		request(p, "GET", "/v2")
		request(p, "GET", "/v2/")
		request(p, "GET", "/v2/fixed")
		request(p, "GET", "/v2/something")
		request(p, "GET", "/v2/files/a/b")
	}
	if allow("noroute") {
		request(p, "GET", "/missing")
	}
	if allow("default") {
		rec := request(d, "GET", "/panic")
		fmt.Printf("CASE default LOGGER %t\n", strings.Contains(logs.String(), "500"))
		fmt.Printf("CASE default RECOVERY %t\n", rec.Code == http.StatusInternalServerError)
		fmt.Printf("CASE default STATUS %d\n", rec.Code)
	}
}

var registerOptional func(func(string) bool, func(http.Handler, string, string) *httptest.ResponseRecorder)
