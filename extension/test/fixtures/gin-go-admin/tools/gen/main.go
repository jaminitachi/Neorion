package main

import (
	"fmt"
	"os"
)

// Filled at run time, so its contents are not unrolled. None of them can reach Gin.
var steps = make([]func() error, 0)

func genModels() error { fmt.Println("gen models"); return nil }
func genApis() error   { fmt.Println("gen apis"); return nil }

func main() {
	steps = append(steps, genModels)
	if len(os.Args) > 1 {
		steps = append(steps, genApis)
	}
	for _, f := range steps {
		if err := f(); err != nil {
			os.Exit(1)
		}
	}
}
