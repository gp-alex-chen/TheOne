package app

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/gitdiff"
)

func TestAppGitDiffBindingsAndSaveDiffNote(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed in PATH")
	}
	a, _, _, _ := testApp(t)
	repo := t.TempDir()

	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=TheOne Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=TheOne Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, string(out))
		}
	}
	run("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("alpha\nbeta\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	run("add", "app.txt")
	run("commit", "-m", "init")
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("alpha\nbeta-2\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	status, err := a.GetGitStatus(repo)
	if err != nil || !status.IsRepo || len(status.Changes) != 1 || status.Changes[0].Path != "app.txt" {
		t.Fatalf("GetGitStatus = %+v err=%v", status, err)
	}

	diff, err := a.GetGitFileDiff(repo, "app.txt", gitdiff.DiffOptions{})
	if err != nil || !diff.FullFile || len(diff.Hunks) != 1 || diff.Additions != 1 || diff.Deletions != 1 {
		t.Fatalf("GetGitFileDiff = %+v err=%v", diff, err)
	}

	note, err := a.SaveGitDiffNote(SaveGitDiffNoteRequest{
		Dir:  repo,
		Body: "# Diff 修改标注\n\n## 1. app.txt (L2)\n改成 beta-3",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(note.Path, filepath.Join(repo, ".theone", "diff-notes")) || note.Hash == "" || note.Size == 0 {
		t.Fatalf("unexpected saved note: %+v", note)
	}
	// Verify saved file passes readInstructionFile and preserves exact hash for PrepareFileInstruction.
	checked, err := readInstructionFile(note.Path)
	if err != nil || checked.Hash != note.Hash || checked.Size != note.Size {
		t.Fatalf("readInstructionFile mismatch: checked=%+v note=%+v err=%v", checked, note, err)
	}
	// Verify repo git status remains clean of .theone/diff-notes.
	statusAfter, err := a.GetGitStatus(repo)
	if err != nil || len(statusAfter.Changes) != 1 {
		t.Fatalf("diff-notes polluted git status: %+v err=%v", statusAfter, err)
	}

	if _, err := a.SaveGitDiffNote(SaveGitDiffNoteRequest{Dir: repo, Body: "   "}); err == nil {
		t.Fatal("expected error for blank diff note body")
	}

	// Pre-existing .gitignore without effective ignore rules must block saving
	// instead of polluting git status or overwriting user's .gitignore.
	guardedRepo := t.TempDir()
	runIn := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=TheOne Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=TheOne Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, string(out))
		}
	}
	runIn(guardedRepo, "init", "-b", "main")
	notesDir := filepath.Join(guardedRepo, ".theone", "diff-notes")
	if err := os.MkdirAll(notesDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, badIgnore := range []string{"# comment only\n", "*\n!*.md\n"} {
		ignorePath := filepath.Join(notesDir, ".gitignore")
		if err := os.WriteFile(ignorePath, []byte(badIgnore), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := a.SaveGitDiffNote(SaveGitDiffNoteRequest{Dir: guardedRepo, Body: "# secret\n"}); err == nil {
			t.Fatalf("expected refusal when .gitignore is %q", badIgnore)
		}
		gotIgnore, _ := os.ReadFile(ignorePath)
		if string(gotIgnore) != badIgnore {
			t.Fatalf("user .gitignore was modified: %q", string(gotIgnore))
		}
		entries, _ := os.ReadDir(notesDir)
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), "note-") {
				t.Fatalf("unignored note file was created: %s", entry.Name())
			}
		}
	}

	// Even when git executable is missing from PATH, a directory inside a Git repo
	// (.git marker present) must refuse unverified note writes rather than leaking into git status.
	origLookPath := a.lookPath
	a.lookPath = func(string) (string, error) { return "", os.ErrNotExist }
	defer func() { a.lookPath = origLookPath }()
	if err := os.WriteFile(filepath.Join(notesDir, ".gitignore"), []byte("# comment only\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := a.SaveGitDiffNote(SaveGitDiffNoteRequest{Dir: guardedRepo, Body: "# must block without git\n"}); err == nil {
		t.Fatal("expected SaveGitDiffNote to refuse writing into a Git repo when git is unavailable")
	}
	entries, _ := os.ReadDir(notesDir)
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "note-") {
			t.Fatalf("note file created without git ignore verification: %s", entry.Name())
		}
	}
}
