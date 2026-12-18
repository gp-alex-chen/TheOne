package antigravity

import (
	"context"
	"io"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func TestAntigravityACPHistoryHandshakePaginationAndWindowsPaths(t *testing.T) {
	body := `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"list":{}}}}}
{"jsonrpc":"2.0","id":2,"result":{"sessions":[{"sessionId":"01900000-0000-7000-8000-000000000001","cwd":"/D:/work/one","title":"Native title","updatedAt":"2026-01-01T01:02:03Z"}],"nextCursor":"second"}}
{"jsonrpc":"2.0","id":3,"result":{"sessions":[{"sessionId":"01900000-0000-7000-8000-000000000002","cwd":"C:\\work\\two","title":"","updatedAt":"2026-01-01T01:02:04Z"},{"sessionId":"unsafe&command","cwd":"C:/work"},{"sessionId":"01900000-0000-7000-8000-000000000003","cwd":"relative"}],"nextCursor":null}}
`
	f := &rpcFixture{Reader: strings.NewReader(body)}
	c := &ACP{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
	list, err := c.ListSessions(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 2 || list[0].Ref.Provider != provider.Antigravity || list[0].Dir != filepath.Clean(`D:\work\one`) || list[0].Name != "Native title" || list[1].Name == "" {
		t.Fatalf("metadata: %#v", list)
	}
	var methods []string
	for _, r := range f.requests {
		methods = append(methods, r["method"].(string))
		if r["jsonrpc"] != "2.0" {
			t.Fatal("not ACP JSON-RPC 2.0", r)
		}
	}
	if !reflect.DeepEqual(methods, []string{"initialize", "session/list", "session/list"}) || !f.closed {
		t.Fatal(methods, f.closed)
	}
	if f.requests[2]["params"].(map[string]any)["cursor"] != "second" {
		t.Fatal("pagination omitted")
	}
}

func TestAntigravityACPRejectsUnavailableCapabilityAndIncompleteCatalog(t *testing.T) {
	init := `{"id":1,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"list":{}}}}}` + "\n"
	for _, body := range []string{
		`{"id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}` + "\n",
		`{"id":1,"result":{"protocolVersion":2,"agentCapabilities":{"sessionCapabilities":{"list":{}}}}}` + "\n",
		init + `{"id":2,"result":{}}` + "\n",
		init + `{"id":2,"result":{"sessions":[],"nextCursor":"same"}}` + "\n" + `{"id":3,"result":{"sessions":[],"nextCursor":"same"}}` + "\n",
		init + `{"id":2,"result":{"sessions":[],"nextCursor":"more"}}` + "\n" + `{"id":3,"error":{"message":"synthetic failure"}}` + "\n",
	} {
		f := &rpcFixture{Reader: strings.NewReader(body)}
		c := &ACP{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
		if list, err := c.ListSessions(context.Background()); err == nil || list != nil {
			t.Fatal("partial/unsupported catalog accepted", list, err)
		}
		if !f.closed {
			t.Fatal("ACP connection leaked")
		}
	}
}

func TestAntigravityWindowsDirectoryNormalization(t *testing.T) {
	for _, path := range []string{`relative`, `/home/example`, `C:relative`, "C:\\bad\npath", "C:\\work\t", `///D:/work`, `file:///D:/work`} {
		if _, err := normalizeAntigravityDirectory(path); err == nil {
			t.Fatalf("unsafe cwd accepted: %q", path)
		}
	}
	for _, path := range []string{`/D:/work/project/`, `D:\work\project`, `D:/work/project`} {
		got, err := normalizeAntigravityDirectory(path)
		if err != nil || got != filepath.Clean(`D:\work\project`) {
			t.Fatal(got, err)
		}
	}
}

func TestAntigravityACPPreservesIdentityWithoutOptionalDisplayTimestamp(t *testing.T) {
	body := `{"id":1,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"list":{}}}}}` + "\n" +
		`{"id":2,"result":{"sessions":[{"sessionId":"01900000-0000-7000-8000-000000000001","cwd":"C:/work"}]}}` + "\n"
	f := &rpcFixture{Reader: strings.NewReader(body)}
	c := &ACP{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
	list, err := c.ListSessions(context.Background())
	if err != nil || len(list) != 1 || !list[0].Time.IsZero() {
		t.Fatal("optional timestamp hid restorable identity", list, err)
	}
}

func TestAntigravityACPRejectsMalformedListCapabilityBeforeCallingList(t *testing.T) {
	for _, capability := range []string{`false`, `"invalid"`, `[]`} {
		body := `{"id":1,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"list":` + capability + `}}}}` + "\n" + `{"id":2,"result":{"sessions":[]}}` + "\n"
		f := &rpcFixture{Reader: strings.NewReader(body)}
		c := &ACP{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
		if _, err := c.ListSessions(context.Background()); err == nil || len(f.requests) != 1 {
			t.Fatalf("malformed capability %s used for list", capability)
		}
	}
}

func TestAntigravityACPLimitsAllRowsAndDetectsIdentityConflictsWithoutTimestamp(t *testing.T) {
	init := `{"id":1,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"list":{}}}}}` + "\n"
	for _, rows := range []string{
		strings.Repeat(`{"sessionId":"invalid"},`, 100000) + `{"sessionId":"invalid"}`,
		`{"sessionId":"01900000-0000-7000-8000-000000000001","cwd":"C:/one"},{"sessionId":"01900000-0000-7000-8000-000000000001","cwd":"C:/two"}`,
	} {
		body := init + `{"id":2,"result":{"sessions":[` + rows + `]}}` + "\n"
		f := &rpcFixture{Reader: strings.NewReader(body)}
		c := &ACP{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
		if list, err := c.ListSessions(context.Background()); err == nil || list != nil {
			t.Fatal("invalid complete catalog accepted", len(list), err)
		}
	}
}

func TestAntigravityACPFailedStartReturnsNoTransport(t *testing.T) {
	conn, err := openAntigravityACPProcess(context.Background(), filepath.Join(t.TempDir(), "missing.exe"))
	if err == nil || conn != nil {
		t.Fatal("failed start must not return a transport", err)
	}
}

func TestAntigravityTitleSanitizesBrokenUTF8TruncationAndEllipsis(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "broken UTF-8 replacement tail with ASCII ellipsis",
			in:   "这里应该也做一个竖线，表示正常均匀使用到了哪里，然后\ufffd\ufffd...",
			want: "这里应该也做一个竖线，表示正常均匀使用到了哪里，然后",
		},
		{
			name: "broken UTF-8 replacement tail with Unicode ellipsis",
			in:   "这里应该也做一个竖线，表示正常均匀使用到了哪里，然后\ufffd…",
			want: "这里应该也做一个竖线，表示正常均匀使用到了哪里，然后",
		},
		{
			name: "long 80-byte boundary truncation with ASCII ellipsis",
			in:   "这里应该也做一个竖线，表示正常均匀使用到了哪里，然后12...",
			want: "这里应该也做一个竖线，表示正常均匀使用到了哪里，然后12",
		},
		{
			name: "multiline 80-byte truncation strips ellipsis before dropping newlines",
			in:   strings.Repeat("abcdefg\n", 11)[:80] + "...",
			want: strings.Repeat("abcdefg", 10),
		},
		{
			name: "80-byte ASCII truncation with ellipsis",
			in:   strings.Repeat("a", 80) + "...",
			want: strings.Repeat("a", 80),
		},
		{
			name: "72-byte natural ellipsis preserved",
			in:   strings.Repeat("测", 23) + "...",
			want: strings.Repeat("测", 23) + "...",
		},
		{
			name: "75-byte natural ellipsis preserved",
			in:   strings.Repeat("测", 24) + "...",
			want: strings.Repeat("测", 24) + "...",
		},
		{
			name: "93-byte natural ellipsis beyond truncation window preserved",
			in:   strings.Repeat("测", 30) + "...",
			want: strings.Repeat("测", 30) + "...",
		},
		{
			name: "middle replacement char stripped without dropping unrelated suffix",
			in:   "前缀\ufffd后缀...",
			want: "前缀后缀...",
		},
		{
			name: "short deliberate ellipsis preserved",
			in:   "WIP...",
			want: "WIP...",
		},
		{
			name: "all replacement chars become empty for fallback",
			in:   "\ufffd\ufffd...",
			want: "",
		},
		{
			name: "over 120 runes bounded without adding ellipsis",
			in:   strings.Repeat("测", 130),
			want: strings.Repeat("测", 120),
		},
	}
	for _, tc := range cases {
		if got := antigravityTitle(tc.in); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}
