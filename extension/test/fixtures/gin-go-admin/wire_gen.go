//go:build ignore

// A standalone generator (`go run wire_gen.go`): never part of the root package, so its main is not the server's.
package main

import "fmt"

var steps []func()

func main() {
	steps = append(steps, func() { fmt.Println("wire") })
	for _, f := range steps {
		f()
	}
}
