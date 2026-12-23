//go:build integration && windows

package reviewtool

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

func TestReviewGUIExecutableFeedbackCLIIntegration(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	bin := filepath.Join(t.TempDir(), "TheOne 回传.exe")
	build := exec.CommandContext(ctx, "go", "build", "-tags", "webview2 production", "-ldflags", "-H windowsgui", "-o", bin, "../..")
	winproc.ConfigureHidden(build)
	if data, err := build.CombinedOutput(); err != nil {
		t.Fatal(err, string(data))
	}
	pipe, _, err := Listen(ctx, func(_ context.Context, pid uint32, req Request) Result {
		if pid == 0 || int(pid) == os.Getpid() {
			return Result{Status: "wrong process"}
		}
		return Result{Status: "accepted", Message: req.Feedback + req.Instruction + "🔍"}
	})
	if err != nil {
		t.Fatal(err)
	}
	const withFeedback = "& { $OutputEncoding=[Text.UTF8Encoding]::new($false); @{feedback='复核意见';instruction='只核对'} | ConvertTo-Json -Compress | & $env:THEONE_EXECUTABLE review feedback --json | Out-String }"
	for _, test := range []struct{ shell, command, expected string }{
		{"pwsh", "& $env:THEONE_EXECUTABLE review feedback | Out-String", ""},
		{"pwsh", withFeedback, "复核意见只核对"},
		{"powershell.exe", withFeedback, "复核意见只核对"},
	} {
		cmd := exec.CommandContext(ctx, test.shell, "-NoProfile", "-NonInteractive", "-Command", test.command)
		winproc.ConfigureHidden(cmd)
		cmd.Env = append(os.Environ(), "THEONE_EXECUTABLE="+bin, "THEONE_REVIEW_PIPE="+pipe)
		data, err := cmd.CombinedOutput()
		var got Result
		if err != nil || json.Unmarshal(data, &got) != nil || got.Status != "accepted" || got.Message != test.expected+"🔍" {
			t.Fatalf("%v %s %x", err, data, data)
		}
	}

	draftPipe, _, err := ListenDraft(ctx, func(_ context.Context, pid uint32, req DraftRequest) Result {
		if pid == 0 || int(pid) == os.Getpid() {
			return Result{Status: "rejected", Message: "wrong process"}
		}
		if err := VerifyClientProcess(os.Getpid(), pid, bin); err != nil {
			return Result{Status: "rejected", Message: err.Error()}
		}
		return Result{Status: "delivered", Message: req.Requirement + "|" + req.Handoff + "|" + req.Mode + "🔍"}
	})
	if err != nil {
		t.Fatal(err)
	}
	const draftCmd = "& { $OutputEncoding=[Text.UTF8Encoding]::new($false); @{requirement='主会话审核范围';handoff='改动摘要';mode='reuse'} | ConvertTo-Json -Compress | & $env:THEONE_EXECUTABLE review request --json | Out-String }"
	for _, shell := range []string{"pwsh", "powershell.exe"} {
		if _, err := exec.LookPath(shell); err != nil {
			continue
		}
		cmd := exec.CommandContext(ctx, shell, "-NoProfile", "-NonInteractive", "-Command", draftCmd)
		winproc.ConfigureHidden(cmd)
		cmd.Env = append(os.Environ(), "THEONE_EXECUTABLE="+bin, DraftPipeEnv+"="+draftPipe)
		data, err := cmd.CombinedOutput()
		var got Result
		if err != nil || json.Unmarshal(data, &got) != nil || got.Status != "delivered" || got.Message != "主会话审核范围|改动摘要|reuse🔍" {
			t.Fatalf("%s draft failed: %v %s", shell, err, data)
		}
	}
	bad := exec.CommandContext(ctx, bin, "review", "request", "--json")
	winproc.ConfigureHidden(bad)
	bad.Stdin = strings.NewReader(`{"requirement":""}`)
	bad.Env = append(os.Environ(), DraftPipeEnv+"="+draftPipe)
	badOut, badErr := bad.CombinedOutput()
	var badGot Result
	if badErr == nil || json.Unmarshal(badOut, &badGot) != nil || badGot.Status != "rejected" {
		t.Fatalf("empty draft must exit non-zero with rejected JSON: err=%v out=%s", badErr, badOut)
	}
}
