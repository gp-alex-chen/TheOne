package session

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func BenchmarkHistoryCatalog(b *testing.B) {
	for _, tc := range []struct{ projects, sessions int }{{10, 100}, {50, 1000}, {200, 10000}} {
		b.Run(fmt.Sprintf("%dProjects/%dSessions", tc.projects, tc.sessions), func(b *testing.B) {
			root := b.TempDir()
			for i := range tc.projects {
				dir := filepath.Join(root, fmt.Sprintf("project-%d", i))
				if err := os.Mkdir(dir, 0o700); err != nil {
					b.Fatal(err)
				}
				for j := i; j < tc.sessions; j += tc.projects {
					file := filepath.Join(dir, fmt.Sprintf("session-%d.jsonl", j))
					if err := os.WriteFile(file, []byte(`{"type":"user","message":"synthetic"}`+"\n"), 0o600); err != nil {
						b.Fatal(err)
					}
				}
			}
			for _, mode := range []string{"cold", "refresh"} {
				b.Run(mode, func(b *testing.B) {
					c := NewCatalog(root)
					if mode == "refresh" {
						c.Snapshot()
					}
					for b.Loop() {
						if mode == "cold" {
							c = NewCatalog(root)
						} else {
							c.Invalidate()
						}
						got, warnings := c.SnapshotWithWarnings()
						if len(got) != tc.sessions || len(warnings) != 0 || got[0].Text != "synthetic" {
							b.Fatalf("got %d sessions, warnings: %v", len(got), warnings)
						}
					}
				})
			}
		})
	}
}
