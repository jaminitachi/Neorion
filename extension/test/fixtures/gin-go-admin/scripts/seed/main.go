package main

import "fmt"

var handlers []func()

func main() {
	for _, h := range handlers {
		h()
	}
	fmt.Println("seed")
}
