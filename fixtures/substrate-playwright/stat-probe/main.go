package main

import (
	"fmt"
	"os"
	"time"
)

// Measure the extra metadata lookup separately, after the timed HTTP requests.
func main() {
	start := time.Now()
	for range 100 {
		if _, err := os.Lstat("/run/ci-agent-browser-command/ready.json"); err != nil {
			panic(err)
		}
	}
	fmt.Println(time.Since(start).Nanoseconds() / 100)
}
