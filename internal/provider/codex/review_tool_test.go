package codex

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
)

func TestReviewToolNativeRegistrationAndCallback(t *testing.T) {
	p, source, _ := referenceFixture(t)
	source.generation = 7
	source.turnID = "turn"
	source.turnStatus = "inProgress"
	relay, wire := testRelay(t)
	dialRelay(t, relay)
	source.relay = relay
	host := newNativeReviewRuntime(p, source, relay)
	defer host.Close()
	raw := []byte(`{"id":1,"method":"thread/start","params":{}}`)
	source.id = ""
	if data, err := host.client(raw); err != nil || strings.Contains(string(data), "theone_review") {
		t.Fatal(string(data), err)
	}
	host.review = func(ctx context.Context, child string, r reviewtool.Request, check func() error) reviewtool.Result {
		if child != "codex:"+source.id || r.Feedback != "核对" || check() != nil {
			return reviewtool.Result{Status: "bad_source"}
		}
		return reviewtool.Result{Status: "accepted"}
	}
	if data, err := host.client(raw); err != nil || !strings.Contains(string(data), "theone_review") || !strings.Contains(string(data), "submit_feedback") || strings.Contains(string(data), "resolve_report") {
		t.Fatal(string(data), err)
	}
	source.id = "01900000-0000-7000-8000-000000000099"
	for _, args := range []string{`{"feedback":"核对"}`, `{"target":"other"}`} {
		msg := []byte(`{"id":"call","method":"item/tool/call","params":{"namespace":"theone_review","tool":"submit_feedback","arguments":` + args + `,"threadId":"` + source.id + `","turnId":"turn","callId":"` + args[2:5] + `"}}`)
		if !host.server(msg) {
			t.Fatal("review callback not consumed")
		}
		reply := string(<-wire.requests)
		if strings.Contains(reply, "accepted") != strings.Contains(args, "核对") {
			t.Fatal(reply)
		}
	}
}

func TestCodexReviewRequestEnvInjectionAndLegacyToolCompat(t *testing.T) {
	p, source, _ := referenceFixture(t)
	source.generation = 7
	source.turnID = "turn-main"
	source.turnStatus = "inProgress"
	relay, wire := testRelay(t)
	dialRelay(t, relay)
	source.relay = relay
	host := newNativeReviewRuntime(p, source, relay)
	defer host.Close()
	host.requestEnv = map[string]string{
		"THEONE_EXECUTABLE":          `C:\app\TheOne.exe`,
		"THEONE_REVIEW_REQUEST_PIPE": "01900000-0000-7000-8000-0000000000aa",
	}

	// Ordinary session must NOT enable experimentalApi or inject dynamicTools.
	initRaw := []byte(`{"id":1,"method":"initialize","params":{"clientInfo":{"name":"codex"}}}`)
	if data, err := host.client(initRaw); err != nil || string(data) != string(initRaw) {
		t.Fatalf("ordinary initialize modified: %s err=%v", string(data), err)
	}

	// thread/start and thread/resume both merge shell_environment_policy.set while preserving existing config.
	source.id = ""
	for _, raw := range []string{
		`{"id":2,"method":"thread/start","params":{"config":{"model":"gpt-5","shell_environment_policy":{"inherit":"core","set":{"USER_KEEP":"1"}}}}}`,
		`{"id":3,"method":"thread/resume","params":{"threadId":"old","config":{"shell_environment_policy.set":{"USER_KEEP":"2"}}}}`,
	} {
		got, err := host.client([]byte(raw))
		if err != nil {
			t.Fatal(err)
		}
		text := string(got)
		if strings.Contains(text, "dynamicTools") || strings.Contains(text, "request_review") {
			t.Fatalf("ordinary session must not register dynamic request_review: %s", text)
		}
		if !strings.Contains(text, "THEONE_REVIEW_REQUEST_PIPE") || !strings.Contains(text, "USER_KEEP") {
			t.Fatalf("merged shell env missing expected keys: %s", text)
		}
		if strings.Contains(raw, `"inherit":"core"`) && !strings.Contains(text, `"inherit":"core"`) {
			t.Fatalf("existing shell_environment_policy.inherit lost: %s", text)
		}
	}

	// Auxiliary threads must never receive review request env.
	auxRaw := []byte(`{"id":4,"method":"thread/start","params":{"ephemeral":true,"threadSource":"thread_title"}}`)
	if got, err := host.client(auxRaw); err != nil || string(got) != string(auxRaw) {
		t.Fatalf("auxiliary thread unexpectedly modified: %s err=%v", string(got), err)
	}

	// Resuming a known review child thread inside an existing terminal omits requestEnv.
	childID := "01900000-0000-7000-8000-0000000000cc"
	host.requestAllow = func(key string) bool { return key != "codex:"+childID }
	resumeChildRaw := []byte(`{"id":41,"method":"thread/resume","params":{"threadId":"` + childID + `"}}`)
	if got, err := host.client(resumeChildRaw); err != nil || strings.Contains(string(got), "THEONE_REVIEW_REQUEST_PIPE") {
		t.Fatalf("resuming review child must omit requestEnv: %s err=%v", string(got), err)
	}
	host.requestAllow = nil

	// Legacy persisted request_review calls are cleanly answered with deprecation guidance instead of hanging.
	source.id = "01900000-0000-7000-8000-000000000099"
	legacyMsg := []byte(`{"id":"c1","method":"item/tool/call","params":{"namespace":"theone_review","tool":"request_review","arguments":{"requirement":"核对"},"threadId":"` + source.id + `","turnId":"turn-main","callId":"c1"}}`)
	if !host.server(legacyMsg) {
		t.Fatal("legacy request_review call not consumed")
	}
	reply := string(<-wire.requests)
	if !strings.Contains(reply, `"success":false`) || !strings.Contains(reply, "review request --json") {
		t.Fatalf("unexpected legacy deprecation reply: %s", reply)
	}

	// Review child session must never inject requestEnv even if somehow populated.
	host.review = func(context.Context, string, reviewtool.Request, func() error) reviewtool.Result {
		return reviewtool.Result{Status: "accepted"}
	}
	source.id = ""
	if got, err := host.client([]byte(`{"id":5,"method":"thread/start","params":{}}`)); err != nil || strings.Contains(string(got), "THEONE_REVIEW_REQUEST_PIPE") || !strings.Contains(string(got), "submit_feedback") {
		t.Fatalf("review session must only expose submit_feedback without requestEnv: %s err=%v", string(got), err)
	}
}

func TestCodexReviewRequestCallerTracksAtomicThreadAndProjectDirectorySwitch(t *testing.T) {
	p, source, _ := referenceFixture(t)
	source.generation = 9
	source.sharedPID = 4321
	source.dir = `C:\proj-a`

	idA, dirA, pidA, checkA, err := p.ReviewRequestCaller(source.token)
	if err != nil || idA != source.id || dirA != `C:\proj-a` || pidA != 4321 || checkA() != nil {
		t.Fatalf("unexpected initial caller: id=%q dir=%q pid=%d err=%v", idA, dirA, pidA, err)
	}

	// Simulate in-terminal /resume switching to project B thread via protocol frames.
	idB := "01900000-0000-7000-8000-0000000000bb"
	source.client([]byte(`{"id":"r1","method":"thread/resume","params":{"threadId":"` + idB + `"}}`))
	// While switch is pending, caller must be rejected.
	if _, _, _, _, err := p.ReviewRequestCaller(source.token); err == nil {
		t.Fatal("expected pending switch to reject ReviewRequestCaller")
	}
	respB, _ := json.Marshal(map[string]any{
		"id": "r1",
		"result": map[string]any{
			"thread": map[string]any{
				"id":     idB,
				"cwd":    `C:\proj-b`,
				"status": map[string]any{"type": "idle"},
			},
		},
	})
	source.server(respB)

	// Old checkA must now fail, while fresh caller returns atomic (idB, C:\proj-b).
	if checkA() == nil {
		t.Fatal("stale checkA must fail after project switch")
	}
	gotID, gotDir, gotPID, checkB, err := p.ReviewRequestCaller(source.token)
	if err != nil || gotID != idB || gotDir != `C:\proj-b` || gotPID != 4321 || checkB() != nil {
		t.Fatalf("unexpected switched caller: id=%q dir=%q pid=%d err=%v", gotID, gotDir, gotPID, err)
	}

	// Switching to a new thread whose response omits thread.cwd clears stale dir so caller rejects.
	idC := "01900000-0000-7000-8000-0000000000cc"
	source.client([]byte(`{"id":"r2","method":"thread/resume","params":{"threadId":"` + idC + `"}}`))
	respC, _ := json.Marshal(map[string]any{
		"id": "r2",
		"result": map[string]any{
			"thread": map[string]any{
				"id":     idC,
				"status": map[string]any{"type": "idle"},
			},
		},
	})
	source.server(respC)
	if _, _, _, _, err := p.ReviewRequestCaller(source.token); err == nil {
		t.Fatal("thread switch with missing cwd must clear stale dir and reject caller")
	}

	// Restore valid dir on idC then verify duplicate active connection on same generation is rejected.
	source.mu.Lock()
	source.dir = `C:\proj-c`
	source.mu.Unlock()
	_, _, _, checkC, err := p.ReviewRequestCaller(source.token)
	if err != nil {
		t.Fatal(err)
	}
	dup := p.observe("other-terminal", `C:\proj-c`)
	dup.id, dup.generation, dup.connected = idC, 9, true
	if _, _, _, _, err := p.ReviewRequestCaller(source.token); err == nil {
		t.Fatal("duplicate active thread connection must be rejected")
	}
	if checkC() == nil {
		t.Fatal("checkC must fail when duplicate active connection appears")
	}
}
