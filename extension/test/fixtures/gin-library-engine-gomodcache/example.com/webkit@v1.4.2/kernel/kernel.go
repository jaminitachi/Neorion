package kernel

import "context"

var inits []func()

func RegisterInitFunc(fn func()) { inits = append(inits, fn) }

// Boot runs the registered init functions in order.
func Boot(ctx context.Context) {
	_ = ctx
	for _, fn := range inits {
		fn()
	}
}
