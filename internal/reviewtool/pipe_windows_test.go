package reviewtool

import (
	"context"
	"os"
	"testing"
	"time"
)

func TestReviewPipeDeliversArgumentsAndStopsWithSession(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	received := make(chan uint32, 1)
	pipe, done, err := Listen(ctx, func(ctx context.Context, pid uint32, req Request) Result {
		received <- pid
		return Result{Status: "accepted", Message: req.Feedback}
	})
	if err != nil {
		t.Fatal(err)
	}
	client, stop := context.WithTimeout(ctx, 5*time.Second)
	defer stop()
	result := call(client, pipe, Request{Feedback: "审核结果"})
	if result.Status != "accepted" || result.Message != "审核结果" || int(<-received) != os.Getpid() {
		t.Fatal(result)
	}
	second := call(client, pipe, Request{Feedback: "连续第二次"})
	if second.Status != "accepted" || second.Message != "连续第二次" || int(<-received) != os.Getpid() {
		t.Fatal(second)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("listener outlived review")
	}
	if r := call(context.Background(), pipe, Request{}); r.Status == "accepted" {
		t.Fatal("closed endpoint accepted another request")
	}
}
func TestReviewCLIRejectsInvalidInputOutsideSession(t *testing.T) {
	t.Setenv("THEONE_REVIEW_PIPE", "")
	if r := call(context.Background(), "", Request{}); r.Status != "rejected" {
		t.Fatal(r)
	}
	t.Setenv(DraftPipeEnv, "")
	if r := callDraft(context.Background(), "", DraftRequest{Requirement: "核对"}); r.Status != "rejected" {
		t.Fatal(r)
	}
}

func TestDraftPipeDeliversRequestAndStopsWithSession(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	received := make(chan uint32, 1)
	pipe, done, err := ListenDraft(ctx, func(_ context.Context, pid uint32, req DraftRequest) Result {
		received <- pid
		return Result{Status: "opened", Message: req.Requirement + "|" + req.Handoff + "|" + req.Mode}
	})
	if err != nil {
		t.Fatal(err)
	}
	client, stop := context.WithTimeout(ctx, 5*time.Second)
	defer stop()
	result := callDraft(client, pipe, DraftRequest{Requirement: "核对改动", Handoff: "已测单测", Mode: "reuse"})
	if result.Status != "opened" || result.Message != "核对改动|已测单测|reuse" || int(<-received) != os.Getpid() {
		t.Fatal(result)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("draft listener outlived session")
	}
	if r := callDraft(context.Background(), pipe, DraftRequest{Requirement: "核对"}); r.Status == "opened" {
		t.Fatal("closed draft endpoint accepted another request")
	}
}

func TestVerifyClientProcessChecksExeAndAncestry(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	self := os.Getpid()
	parent := os.Getppid()
	if err := VerifyClientProcess(parent, uint32(self), exe); err != nil {
		t.Fatalf("expected child process under parent to verify: %v", err)
	}
	if err := VerifyClientProcess(self, uint32(self), exe); err == nil {
		t.Fatal("expected root process pretending to be its own child to be rejected")
	}
	if err := VerifyClientProcess(parent, uint32(self), exe+".other.exe"); err == nil {
		t.Fatal("expected mismatched executable path to be rejected")
	}
	if err := VerifyClientProcess(0, uint32(self), exe); err == nil {
		t.Fatal("expected zero root pid to be rejected")
	}
	if err := VerifyClientProcess(parent, 0, exe); err == nil {
		t.Fatal("expected zero client pid to be rejected")
	}
	if err := VerifyClientProcess(4, uint32(self), exe); err == nil {
		t.Fatal("expected unrelated root pid to be rejected")
	}
}
