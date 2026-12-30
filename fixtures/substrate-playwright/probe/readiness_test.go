package supervisor

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"
)

// Only linked into the two hosted probes, never into the Runner image.
func TestActorBrowserReadinessTiming(t *testing.T) {
	expect := os.Getenv("EXPECT_READY") == "yes"
	var timings [5]int64
	for i := range timings {
		start := time.Now()
		got := browserReady()
		timings[i] = time.Since(start).Nanoseconds()
		if got != expect {
			t.Fatalf("browser status = %t, want %t", got, expect)
		}
	}
	b, err := json.Marshal(timings)
	if err != nil {
		t.Fatal(err)
	}
	fmt.Printf("PROBE_NS %s\n", b)
}
