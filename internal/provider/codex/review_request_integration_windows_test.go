//go:build windows && integration

package codex

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

func runCodexShellProbeTurn(t *testing.T, ctx context.Context, live *Live, env []string, req provider.OpenRequest, probeCmd string) string {
	t.Helper()
	var mu sync.Mutex
	var observedOutput string
	var requested bool

	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Tools json.RawMessage `json:"tools"`
			Input json.RawMessage `json:"input"`
			Text  struct {
				Format struct {
					Type string `json:"type"`
				} `json:"format"`
			} `json:"text"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		if body.Text.Format.Type == "json_schema" {
			emitSharedFixtureResponse(w, map[string]any{"type": "message", "id": "msg_title", "role": "assistant", "phase": "final_answer", "status": "completed", "content": []any{map[string]any{"type": "output_text", "text": `{"title":"Probe"}`, "annotations": []any{}}}})
			return
		}
		mu.Lock()
		already := requested
		if !already {
			requested = true
		}
		mu.Unlock()
		if !already {
			// Pick the shell execution tool exposed by this Codex CLI build (exec_command / shell_command / shell).
			var tools []struct {
				Name string `json:"name"`
			}
			_ = json.Unmarshal(body.Tools, &tools)
			toolName := ""
			for _, candidate := range []string{"exec_command", "shell_command", "shell"} {
				for _, tool := range tools {
					if tool.Name == candidate {
						toolName = candidate
						break
					}
				}
				if toolName != "" {
					break
				}
			}
			if toolName == "" {
				t.Errorf("no shell tool found in Codex tool catalog: %s", string(body.Tools))
				emitSharedFixtureResponse(w, map[string]any{"type": "message", "id": "msg_err", "role": "assistant", "phase": "final_answer", "status": "completed", "content": []any{map[string]any{"type": "output_text", "text": "PROBE_NO_SHELL_TOOL", "annotations": []any{}}}})
				return
			}
			var argsRaw []byte
			switch toolName {
			case "exec_command":
				argsRaw, _ = json.Marshal(map[string]any{"cmd": probeCmd})
			case "shell_command":
				argsRaw, _ = json.Marshal(map[string]any{"command": probeCmd})
			default:
				argsRaw, _ = json.Marshal(map[string]any{"command": []string{"powershell.exe", "-NoProfile", "-Command", probeCmd}})
			}
			emitSharedFixtureResponse(w, map[string]any{
				"type":      "function_call",
				"id":        "fc_probe",
				"call_id":   "probe_call_1",
				"name":      toolName,
				"arguments": string(argsRaw),
				"status":    "completed",
			})
			return
		}
		mu.Lock()
		observedOutput = string(body.Input)
		mu.Unlock()
		emitSharedFixtureResponse(w, map[string]any{"type": "message", "id": "msg_done", "role": "assistant", "phase": "final_answer", "status": "completed", "content": []any{map[string]any{"type": "output_text", "text": "PROBE_TURN_COMPLETE", "annotations": []any{}}}})
	}))
	defer model.Close()

	// Point config.toml base_url to this probe's mock server while keeping user shell_environment_policy.
	home := ""
	for _, entry := range env {
		if v, ok := strings.CutPrefix(entry, "CODEX_HOME="); ok {
			home = v
		}
	}
	config := fmt.Sprintf(
		"model=\"test-model\"\nmodel_provider=\"local_fixture\"\napproval_policy=\"never\"\nsandbox_mode=\"danger-full-access\"\n"+
			"[shell_environment_policy]\ninherit=\"all\"\n[shell_environment_policy.set]\nUSER_KEEP=\"from_toml\"\n"+
			"[model_providers.local_fixture]\nname=\"Local fixture\"\nbase_url=%q\nwire_api=\"responses\"\nrequires_openai_auth=false\nsupports_websockets=false\n"+
			"[features]\nplugins=false\nremote_control=false\n"+
			"[projects.%q]\ntrust_level=\"trusted\"\n",
		model.URL+"/v1", req.Dir,
	)
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "auth.json"), []byte(`{"OPENAI_API_KEY":"TEST_NOT_REAL_NO_MODEL_TURN"}`), 0600); err != nil {
		t.Fatal(err)
	}

	changed := make(chan struct{}, 1)
	live.changed = func() {
		select {
		case changed <- struct{}{}:
		default:
		}
	}
	term := startNativePreviewTerminal(t, ctx, live, env, req, changed)
	defer term.Close()

	typed, sent := false, false
	for {
		rows, _ := live.Status(ctx)
		output := term.output.String()
		if !typed && len(rows) > 0 && rows[0].State == "idle" && strings.Contains(output, "test-model") {
			typed = true
			_, _ = term.pty.Write([]byte("\x1b[200~RUN_ENV_PROBE\x1b[201~"))
		}
		if typed && !sent && strings.Contains(output, "RUN_ENV_PROBE") {
			sent = true
			_, _ = term.pty.Write([]byte("\r"))
		}
		if sent && strings.Contains(output, "PROBE_TURN_COMPLETE") {
			mu.Lock()
			res := observedOutput
			mu.Unlock()
			return res
		}
		select {
		case <-changed:
		case <-time.After(150 * time.Millisecond):
		case <-ctx.Done():
			t.Fatalf("probe timed out for token=%s: %s", req.RuntimeToken, output)
		}
	}
}

func TestCodexReviewRequestEnvIsolationOnStartResumeAndReviewIntegration(t *testing.T) {
	bin, home, dir, oldID, env := codexIntegrationFixtureForProvider(t, "local_fixture")
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	// Seed config.toml before starting the shared Codex process so it loads cleanly.
	seed := fmt.Sprintf("model=\"test-model\"\nmodel_provider=\"local_fixture\"\n[shell_environment_policy]\ninherit=\"all\"\n[shell_environment_policy.set]\nUSER_KEEP=\"from_toml\"\n[projects.%q]\ntrust_level=\"trusted\"\n", dir)
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(seed), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "auth.json"), []byte(`{"OPENAI_API_KEY":"TEST_NOT_REAL_NO_MODEL_TURN"}`), 0600); err != nil {
		t.Fatal(err)
	}

	live := newSharedCodexLive(func(string) (string, error) { return bin, nil }, env, home, nil)
	defer live.CloseService()

	// Build a real GUI PE binary to verify full named-pipe + VerifyClientProcess(sharedPID, ...) round-trip.
	hostBin := filepath.Join(t.TempDir(), "TheOne 审核.exe")
	build := exec.CommandContext(ctx, "go", "build", "-tags", "webview2 production", "-ldflags", "-H windowsgui", "-o", hostBin, "../../..")
	winproc.ConfigureHidden(build)
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build GUI PE failed: %v\n%s", err, string(out))
	}

	probeCmd := `Write-Output ("ENV_PROBE|KEEP=" + $env:USER_KEEP + "|EXE=" + $env:THEONE_EXECUTABLE + "|PIPE=" + $env:THEONE_REVIEW_REQUEST_PIPE)`
	draftCmd := `& { $OutputEncoding=[Text.UTF8Encoding]::new($false); Write-Output ("KEEP=" + $env:USER_KEEP); @{requirement='检查核心边界';handoff='已跑单测';mode='new'} | ConvertTo-Json -Compress | & $env:THEONE_EXECUTABLE review request --json | Out-String }`

	// 1. Fresh thread/start receives per-session env, preserves USER_KEEP, and succeeds over real named pipe + VerifyClientProcess(sharedPID).
	var startVerified atomic.Bool
	startToken := "new-codex-start"
	startPipe, _, err := reviewtool.ListenDraft(ctx, func(_ context.Context, pid uint32, req reviewtool.DraftRequest) reviewtool.Result {
		id, gotDir, sharedPID, check, err := live.ReviewRequestCaller(startToken)
		if err != nil {
			return reviewtool.Result{Status: "rejected", Message: "caller: " + err.Error()}
		}
		if sharedPID <= 0 {
			return reviewtool.Result{Status: "rejected", Message: "missing sharedPID"}
		}
		if err := reviewtool.VerifyClientProcess(sharedPID, pid, hostBin); err != nil {
			return reviewtool.Result{Status: "rejected", Message: "verify: " + err.Error()}
		}
		if id == "" || !strings.EqualFold(filepath.Clean(gotDir), filepath.Clean(dir)) || check() != nil || req.Requirement != "检查核心边界" {
			return reviewtool.Result{Status: "rejected", Message: "mismatch"}
		}
		startVerified.Store(true)
		return reviewtool.Result{Status: "delivered", Message: "start-ok"}
	})
	if err != nil {
		t.Fatal(err)
	}
	startOut := runCodexShellProbeTurn(t, ctx, live, env, provider.OpenRequest{
		Dir:          dir,
		RuntimeToken: startToken,
		ReviewRequestEnv: map[string]string{
			"THEONE_EXECUTABLE":          hostBin,
			"THEONE_REVIEW_REQUEST_PIPE": startPipe,
		},
	}, draftCmd)
	if !startVerified.Load() || !strings.Contains(startOut, "KEEP=from_toml") || !strings.Contains(startOut, "delivered") {
		t.Fatalf("thread/start real pipe round-trip failed: verified=%v out=%s", startVerified.Load(), startOut)
	}

	// 2. Legacy thread/resume receives its own per-session env, preserves USER_KEEP, and succeeds over real named pipe + VerifyClientProcess(sharedPID).
	var resumeVerified atomic.Bool
	resumeToken := "codex:" + oldID
	resumePipe, _, err := reviewtool.ListenDraft(ctx, func(_ context.Context, pid uint32, req reviewtool.DraftRequest) reviewtool.Result {
		id, gotDir, sharedPID, check, err := live.ReviewRequestCaller(resumeToken)
		if err != nil {
			return reviewtool.Result{Status: "rejected", Message: "caller: " + err.Error()}
		}
		if sharedPID <= 0 {
			return reviewtool.Result{Status: "rejected", Message: "missing sharedPID"}
		}
		if err := reviewtool.VerifyClientProcess(sharedPID, pid, hostBin); err != nil {
			return reviewtool.Result{Status: "rejected", Message: "verify: " + err.Error()}
		}
		if id != oldID || !strings.EqualFold(filepath.Clean(gotDir), filepath.Clean(dir)) || check() != nil || req.Handoff != "已跑单测" {
			return reviewtool.Result{Status: "rejected", Message: "mismatch"}
		}
		resumeVerified.Store(true)
		return reviewtool.Result{Status: "delivered", Message: "resume-ok"}
	})
	if err != nil {
		t.Fatal(err)
	}
	oldRef := provider.SessionRef{Provider: provider.Codex, ID: oldID}
	resumeOut := runCodexShellProbeTurn(t, ctx, live, env, provider.OpenRequest{
		Ref:          &oldRef,
		Dir:          dir,
		RuntimeToken: resumeToken,
		ReviewRequestEnv: map[string]string{
			"THEONE_EXECUTABLE":          hostBin,
			"THEONE_REVIEW_REQUEST_PIPE": resumePipe,
		},
	}, draftCmd)
	if !resumeVerified.Load() || !strings.Contains(resumeOut, "KEEP=from_toml") || !strings.Contains(resumeOut, "delivered") {
		t.Fatalf("legacy thread/resume real pipe round-trip failed: verified=%v out=%s", resumeVerified.Load(), resumeOut)
	}

	// 3. Review child session on the SAME shared app-server receives NO review-request pipe,
	// proving session-scoped env never leaks across the shared app-server.
	reviewOut := runCodexShellProbeTurn(t, ctx, live, env, provider.OpenRequest{
		Dir:          dir,
		RuntimeToken: "new-codex-review-child",
		ReviewFeedback: func(context.Context, string, reviewtool.Request, func() error) reviewtool.Result {
			return reviewtool.Result{Status: "accepted"}
		},
	}, probeCmd)
	if !strings.Contains(reviewOut, "KEEP=from_toml") {
		t.Fatalf("review child lost user shell env policy: %s", reviewOut)
	}
	if strings.Contains(reviewOut, startPipe) || strings.Contains(reviewOut, resumePipe) || !strings.Contains(reviewOut, "PIPE=") {
		t.Fatalf("review child leaked another session's pipe env: %s", reviewOut)
	}
}
