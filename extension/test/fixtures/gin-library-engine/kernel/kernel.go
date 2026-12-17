package kernel

import (
	"context"
	"log"
)

func Boot(ctx context.Context) {
	_ = ctx
}

func RecoverWithLocalPanicLog() {
	if rec := recover(); rec != nil {
		log.Println("panic:", rec)
	}
}
