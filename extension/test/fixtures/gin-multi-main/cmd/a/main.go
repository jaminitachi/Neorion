package main

import (
	"example.com/fleet/common"
	"example.com/fleet/internal/walk"
)

func main() {
	walk.Tree(walk.Node{}, 0)
	if err := common.NewEngine("a").Run(":80"); err != nil {
		panic(err)
	}
}
