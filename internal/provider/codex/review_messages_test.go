package codex

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func TestReviewMessagePersistsBeforeNativeWriteAndReturnsReceipt(t *testing.T) {
	p, _, target := referenceFixture(t)
	relay, native := testRelay(t)
	dialRelay(t, relay)
	target.relay = relay
	journal := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		receipt, err := p.SendReviewMessage(context.Background(), target.id, target.dir, "approved report", func() error { close(journal); return nil })
		if err == nil && receipt.TurnID != "review-turn" {
			err = errors.New("wrong receipt")
		}
		done <- err
	}()
	request := <-native.requests
	select {
	case <-journal:
	default:
		t.Fatal("native mutation preceded durable claim")
	}
	var body map[string]json.RawMessage
	json.Unmarshal([]byte(request), &body)
	go native.output.Write([]byte(`{"id":` + string(body["id"]) + `,"result":{"turn":{"id":"review-turn"}}}` + "\n"))
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestReviewMessageNeverClaimsBusyChangedAmbiguousOrDisconnectedTarget(t *testing.T) {
	for _, scenario := range []string{"working", "blocked", "unknown", "directory", "pending", "duplicate", "disconnected"} {
		t.Run(scenario, func(t *testing.T) {
			p, _, target := referenceFixture(t)
			dir := target.dir
			switch scenario {
			case "working", "blocked", "unknown":
				target.state = scenario
			case "directory":
				dir += "-other"
			case "pending":
				target.client([]byte(`{"id":41,"method":"thread/resume","params":{"threadId":"` + target.id + `"}}`))
			case "duplicate":
				other := p.observe("duplicate", dir)
				other.id, other.active, other.connected = target.id, true, true
			case "disconnected":
				target.connected = false
			}
			claimed := false
			if _, err := p.SendReviewMessage(context.Background(), telemetryID, dir, "report", func() error { claimed = true; return nil }); err == nil || claimed {
				t.Fatalf("scenario=%s claim=%v err=%v", scenario, claimed, err)
			}
		})
	}
}

func TestReviewMessageJournalFailureWritesNothing(t *testing.T) {
	p, _, target := referenceFixture(t)
	relay, native := testRelay(t)
	dialRelay(t, relay)
	target.relay = relay
	if _, err := p.SendReviewMessage(context.Background(), target.id, target.dir, "report", func() error { return errors.New("disk failure") }); err == nil {
		t.Fatal("journal failure ignored")
	}
	select {
	case value := <-native.requests:
		t.Fatal("sent without journal:", value)
	default:
	}
	if target.state != "idle" || target.internalSend {
		t.Fatal("failed journal reserved the target")
	}
}

func transcriptFixture(responses string) (*Live, *rpcFixture) {
	f := &rpcFixture{Reader: strings.NewReader("{\"id\":1,\"result\":{}}\n" + responses)}
	c := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
	return NewLive(New(c), nil, nil), f
}

func TestCodexConversationTranscriptPaginatesInChronologicalOrderAndGuardsCursorLoop(t *testing.T) {
	p, f := transcriptFixture(`{"id":2,"result":{"data":[{"items":[{"type":"agentMessage","text":"第二轮答复"}]},{"items":[{"type":"userMessage","content":[{"type":"text","text":"第二轮提问"}]}]}],"nextCursor":"page-2"}}
{"id":3,"result":{"data":[{"items":[{"type":"userMessage","content":[{"type":"text","text":"第一轮提问"}]},{"type":"agentMessage","text":"第一轮答复"}]}],"nextCursor":"page-2"}}
`)
	if _, err := p.ReadConversationTranscript(context.Background(), "bad-id", ""); err == nil || len(f.requests) != 0 {
		t.Fatal("invalid codex UUID must fail before opening RPC")
	}
	got, err := p.ReadConversationTranscript(context.Background(), telemetryID, "")
	want := []provider.ConversationMessage{
		{Role: "user", Text: "第一轮提问"},
		{Role: "assistant", Text: "第一轮答复"},
		{Role: "user", Text: "第二轮提问"},
		{Role: "assistant", Text: "第二轮答复"},
	}
	if err != nil || !slices.Equal(got.Messages, want) {
		t.Fatalf("messages=%+v err=%v", got.Messages, err)
	}
	if !f.closed || len(f.requests) != 4 {
		t.Fatalf("expected one closed session and two pages, requests=%v", f.requests)
	}
	for i, req := range f.requests[2:] {
		params := req["params"].(map[string]any)
		if req["method"] != "thread/turns/list" || params["threadId"] != telemetryID || params["sortDirection"] != "desc" || params["itemsView"] != "full" || params["limit"] != float64(20) || params["cursor"] != []any{nil, "page-2"}[i] {
			t.Fatalf("page %d: %v", i, req)
		}
	}
}

func TestCodexTranscriptBoundsAndPartialFailure(t *testing.T) {
	item := func(text string) string { return fmt.Sprintf(`{"type":"agentMessage","text":%q}`, text) }
	page := func(id int, items, cursor string) string {
		return fmt.Sprintf(`{"id":%d,"result":{"data":[{"items":[%s]}],"nextCursor":%q}}`+"\n", id, items, cursor)
	}
	var pages strings.Builder
	for i := 0; i < 10; i++ {
		pages.WriteString(page(i+2, item("ok"), fmt.Sprint(i)))
	}
	full := item(strings.Repeat("x", 32<<10))
	chinese := strings.Repeat("中", (32<<10)/3)
	for _, tc := range []struct {
		name, responses string
		count           int
		first           string
	}{
		{"utf8", page(2, item(chinese+"文"), ""), 1, chinese},
		{"cursor", page(2, item("ok"), strings.Repeat("a", 4097)), 1, "ok"},
		{"pages", pages.String(), 10, "ok"},
		{"bytes", page(2, strings.Repeat(full+",", 16)+item("overflow"), ""), 16, strings.Repeat("x", 32<<10)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, f := transcriptFixture(tc.responses)
			got, err := p.ReadConversationTranscript(context.Background(), telemetryID, "")
			if err != nil || !f.closed || !got.Truncated || len(got.Messages) != tc.count || got.Messages[0].Text != tc.first {
				t.Fatalf("messages=%d truncated=%v closed=%v err=%v", len(got.Messages), got.Truncated, f.closed, err)
			}
		})
	}
	for _, failure := range []string{`{"id":3,"error":{"message":"offline"}}`, `{"id":3,"result":{}}`} {
		p, f := transcriptFixture(page(2, item("partial"), "next") + failure + "\n")
		got, err := p.ReadConversationTranscript(context.Background(), telemetryID, "")
		if err == nil || len(got.Messages) != 0 || !f.closed || len(f.requests) != 4 {
			t.Fatalf("partial export: %+v, err=%v closed=%v", got, err, f.closed)
		}
	}
}
