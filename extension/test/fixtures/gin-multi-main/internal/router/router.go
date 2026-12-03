package router

import "github.com/gin-gonic/gin"

type Registrar interface {
	Register(e *gin.Engine)
	Mount(g *gin.RouterGroup)
}

type Router struct {
	Name  string
	parts []Registrar
}

func (r *Router) Register(e *gin.Engine) {
	r.step0(3)
	v1 := e.Group("/api/v1")
	r.Mount(v1)
	for _, p := range r.parts {
		p.Mount(v1)
	}
	var visit func(n int) int
	visit = func(n int) int {
		if n == 0 {
			return 0
		}
		return visit(n - 1)
	}
	visit(r.depth(10))
}

func (r *Router) Mount(g *gin.RouterGroup) {
	users := g.Group("/users")
	users.GET("/:id", getUser)
	users.POST("", r.createUser)
	r.mountMore(g, 0)
}

func (r *Router) mountMore(g *gin.RouterGroup, n int) {
	if n > 2 {
		return
	}
	g.GET("/ping", ping)
	r.mountMore(g, n+1)
}

func (r *Router) depth(n int) int {
	if n == 0 {
		return r.Mount2(n)
	}
	return r.depth(n - 1)
}

func (r *Router) Mount2(n int) int { return r.depth(n) }

func (r *Router) createUser(c *gin.Context) {}

func getUser(c *gin.Context) {}

func ping(c *gin.Context) {}

func (r *Router) step0(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step1(n-1) + r.step3(n-2)
}

func (r *Router) step1(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step2(n-1) + r.step10(n-2)
}

func (r *Router) step2(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step3(n-1) + r.step17(n-2)
}

func (r *Router) step3(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step4(n-1) + r.step24(n-2)
}

func (r *Router) step4(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step5(n-1) + r.step31(n-2)
}

func (r *Router) step5(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step6(n-1) + r.step38(n-2)
}

func (r *Router) step6(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step7(n-1) + r.step45(n-2)
}

func (r *Router) step7(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step8(n-1) + r.step52(n-2)
}

func (r *Router) step8(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step9(n-1) + r.step59(n-2)
}

func (r *Router) step9(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step10(n-1) + r.step6(n-2)
}

func (r *Router) step10(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step11(n-1) + r.step13(n-2)
}

func (r *Router) step11(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step12(n-1) + r.step20(n-2)
}

func (r *Router) step12(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step13(n-1) + r.step27(n-2)
}

func (r *Router) step13(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step14(n-1) + r.step34(n-2)
}

func (r *Router) step14(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step15(n-1) + r.step41(n-2)
}

func (r *Router) step15(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step16(n-1) + r.step48(n-2)
}

func (r *Router) step16(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step17(n-1) + r.step55(n-2)
}

func (r *Router) step17(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step18(n-1) + r.step2(n-2)
}

func (r *Router) step18(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step19(n-1) + r.step9(n-2)
}

func (r *Router) step19(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step20(n-1) + r.step16(n-2)
}

func (r *Router) step20(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step21(n-1) + r.step23(n-2)
}

func (r *Router) step21(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step22(n-1) + r.step30(n-2)
}

func (r *Router) step22(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step23(n-1) + r.step37(n-2)
}

func (r *Router) step23(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step24(n-1) + r.step44(n-2)
}

func (r *Router) step24(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step25(n-1) + r.step51(n-2)
}

func (r *Router) step25(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step26(n-1) + r.step58(n-2)
}

func (r *Router) step26(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step27(n-1) + r.step5(n-2)
}

func (r *Router) step27(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step28(n-1) + r.step12(n-2)
}

func (r *Router) step28(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step29(n-1) + r.step19(n-2)
}

func (r *Router) step29(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step30(n-1) + r.step26(n-2)
}

func (r *Router) step30(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step31(n-1) + r.step33(n-2)
}

func (r *Router) step31(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step32(n-1) + r.step40(n-2)
}

func (r *Router) step32(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step33(n-1) + r.step47(n-2)
}

func (r *Router) step33(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step34(n-1) + r.step54(n-2)
}

func (r *Router) step34(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step35(n-1) + r.step1(n-2)
}

func (r *Router) step35(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step36(n-1) + r.step8(n-2)
}

func (r *Router) step36(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step37(n-1) + r.step15(n-2)
}

func (r *Router) step37(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step38(n-1) + r.step22(n-2)
}

func (r *Router) step38(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step39(n-1) + r.step29(n-2)
}

func (r *Router) step39(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step40(n-1) + r.step36(n-2)
}

func (r *Router) step40(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step41(n-1) + r.step43(n-2)
}

func (r *Router) step41(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step42(n-1) + r.step50(n-2)
}

func (r *Router) step42(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step43(n-1) + r.step57(n-2)
}

func (r *Router) step43(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step44(n-1) + r.step4(n-2)
}

func (r *Router) step44(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step45(n-1) + r.step11(n-2)
}

func (r *Router) step45(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step46(n-1) + r.step18(n-2)
}

func (r *Router) step46(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step47(n-1) + r.step25(n-2)
}

func (r *Router) step47(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step48(n-1) + r.step32(n-2)
}

func (r *Router) step48(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step49(n-1) + r.step39(n-2)
}

func (r *Router) step49(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step50(n-1) + r.step46(n-2)
}

func (r *Router) step50(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step51(n-1) + r.step53(n-2)
}

func (r *Router) step51(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step52(n-1) + r.step0(n-2)
}

func (r *Router) step52(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step53(n-1) + r.step7(n-2)
}

func (r *Router) step53(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step54(n-1) + r.step14(n-2)
}

func (r *Router) step54(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step55(n-1) + r.step21(n-2)
}

func (r *Router) step55(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step56(n-1) + r.step28(n-2)
}

func (r *Router) step56(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step57(n-1) + r.step35(n-2)
}

func (r *Router) step57(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step58(n-1) + r.step42(n-2)
}

func (r *Router) step58(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step59(n-1) + r.step49(n-2)
}

func (r *Router) step59(n int) int {
	if n <= 0 {
		return 0
	}
	return r.step0(n-1) + r.step56(n-2)
}
