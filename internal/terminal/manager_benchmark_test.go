package terminal

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"math/rand"
	"sync/atomic"
	"testing"
)

// Reuse the same tokens across rounds so late readers must not retire a newer PTY.
func BenchmarkManagerLifecycle(b *testing.B) {
	tokens := []string{"a", "b", "c", "d"}
	for _, mode := range []string{"Kill", "CloseAll"} {
		b.Run(mode, func(b *testing.B) {
			var cleanups atomic.Int64
			started := make([]chan struct{}, 0, len(tokens))
			m := NewManagerWithStart(Callbacks{}, nil, func(string, string, int, int, []string) (Pty, error) {
				ready := make(chan struct{})
				started = append(started, ready)
				return &fakePty{read: make(chan struct{}), readStart: ready}, nil
			})
			b.Cleanup(m.CloseAll)
			for b.Loop() {
				for _, token := range tokens {
					if err := m.StartWithOptions(token, "fixture", ".", nil, func() { cleanups.Add(1) }); err != nil {
						b.Fatal(err)
					}
				}
				for _, ready := range started {
					<-ready
				}
				started = started[:0]
				if mode == "Kill" {
					for _, token := range tokens {
						m.Kill(token)
					}
				} else {
					m.CloseAll()
				}
				if got := cleanups.Swap(0); got != int64(len(tokens)) || len(m.OpenIDs()) != 0 {
					b.Fatalf("cleanups=%d open=%v", got, m.OpenIDs())
				}
			}
		})
	}
}

// Include the real read loop, batching, Base64 bridge and byte-for-byte validation.
// Queue 4 KiB packets only after every simulated terminal has started.
func BenchmarkManagerOutput(b *testing.B) {
	const size = 4 << 20

	for _, count := range []int{1, 4} {
		b.Run(fmt.Sprintf("%dPTY", count), func(b *testing.B) {
			type stream struct {
				token           string
				payload, output []byte
				calls           int
			}
			streams := make([]stream, count)
			rng := rand.New(rand.NewSource(42))
			byToken := make(map[string]*stream, count)
			for i := range streams {
				token := fmt.Sprint(i)
				streams[i] = stream{token: token, payload: make([]byte, size), output: make([]byte, 0, size)}
				rng.Read(streams[i].payload)
				byToken[token] = &streams[i]
			}
			pipes := make([]*controlledPty, 0, count)
			done := make(chan string, count)
			m := NewManagerWithStart(Callbacks{
				Data: func(token, data string) {
					dst := byToken[token]
					var err error
					dst.output, err = base64.StdEncoding.AppendDecode(dst.output, []byte(data))
					if err != nil {
						b.Error(err)
					}
					dst.calls++
				},
				Exit: func(token string, _ ExitInfo) { done <- token },
			}, nil, func(string, string, int, int, []string) (Pty, error) {
				p := newControlledPty(size / 4096)
				pipes = append(pipes, p)
				close(p.readCanReturn)
				return p, nil
			})
			b.Cleanup(m.CloseAll)
			b.SetBytes(size * int64(count))
			total := 0
			for b.Loop() {
				pipes = pipes[:0]
				for i := range streams {
					s := &streams[i]
					s.output, s.calls = s.output[:0], 0
					if err := m.Start(s.token, "fixture", "."); err != nil {
						b.Fatal(err)
					}
				}
				for i, p := range pipes {
					payload := streams[i].payload
					for pos := 0; pos < size; pos += 4096 {
						p.input <- payload[pos : pos+4096]
					}
					close(p.input)
				}
				for range streams {
					s := byToken[<-done]
					if !bytes.Equal(s.output, s.payload) {
						b.Fatalf("%s: got %d bytes with incorrect content", s.token, len(s.output))
					}
					total += s.calls
				}
			}
			b.ReportMetric(float64(total)/float64(b.N), "callbacks/op")
		})
	}
}
