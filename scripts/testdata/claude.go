// Stand-in for the two Claude commands used by scripts/windows_soak.py.
package main

import (
	"fmt"
	"os"
	"time"
)

func main() {
	args := os.Args[1:]
	if len(args) > 0 && args[0] == "agents" {
		fmt.Println("[]")
		return
	}
	if len(args) != 2 || args[0] != "-r" {
		os.Exit(2)
	}
	for n := 0; ; n++ {
		if _, err := fmt.Println("synthetic", args[1], n); err != nil {
			return
		}
		time.Sleep(time.Second)
	}
}
