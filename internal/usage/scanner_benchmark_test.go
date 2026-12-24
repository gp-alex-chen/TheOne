package usage

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

// One operation is a full refresh of N visible sessions under the same project.
// Count file content reads separately from directory walks and metadata lookups.
func BenchmarkUsageScan(b *testing.B) {
	const records = 8
	for _, files := range []int{100, 1000} {
		b.Run(fmt.Sprintf("%dFiles", files), func(b *testing.B) {
			root := b.TempDir()
			ids := make([]string, files)
			for i := range ids {
				ids[i] = fmt.Sprintf("session-%d", i)
				var data strings.Builder
				for j := range records {
					data.WriteString(assistantLine(fmt.Sprintf("%d-%d", i, j), "", usageJSON(2, 1, 0, 0, 0, 0, 0)))
					data.WriteByte('\n')
				}
				writeSession(b, root, "project", ids[i], data.String())
			}
			for _, sessions := range []int{0, 1, 4, 8, 16} {
				label := "cold"
				if sessions > 0 {
					label = fmt.Sprintf("warm-%d", sessions)
				}
				b.Run(label, func(b *testing.B) {
					reads := 0
					read := func(path string) ([]byte, error) { reads++; return os.ReadFile(path) }
					scanner := NewScanner(root)
					if sessions > 0 {
						scanner.Scan(ids[0], "project")
					}
					for b.Loop() {
						if sessions == 0 {
							scanner = NewScanner(root)
						}
						scanner.readFile = read
						for _, id := range ids[:max(1, sessions)] {
							got := scanner.Scan(id, "project")
							if len(got.Warnings) != 0 || !got.SessionFound || got.SessionRequestCount != records ||
								got.ProjectRequestCount != files*records || got.ProjectTotal.InputTokens != int64(2*files*records) {
								b.Fatalf("incorrect summary for %s: %+v", id, got)
							}
						}
					}
					b.ReportMetric(float64(reads)/float64(b.N), "file-reads/op")
				})
			}
		})
	}
}
