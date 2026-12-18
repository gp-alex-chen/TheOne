package gitdiff

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
)

func requireGit(t *testing.T) string {
	t.Helper()
	bin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not installed in PATH")
	}
	return bin
}

func runGitFixture(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=TheOne Test",
		"GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=TheOne Test",
		"GIT_COMMITTER_EMAIL=test@example.com",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
}

func writeFixtureFile(t *testing.T, root, rel, body string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestGetStatusAndDiffAcrossFileKinds(t *testing.T) {
	requireGit(t)
	repo := t.TempDir()
	runGitFixture(t, repo, "init", "-b", "main")
	writeFixtureFile(t, repo, "README.md", "line1\nline2\nline3\nline4\n")
	writeFixtureFile(t, repo, "internal/old.go", "package p\n\nfunc Old() int { return 1 }\n")
	writeFixtureFile(t, repo, "remove.txt", "bye 1\nbye 2\n")
	writeFixtureFile(t, repo, "中文目录/说明.txt", "第一行\n第二行\n")
	runGitFixture(t, repo, "add", ".")
	runGitFixture(t, repo, "commit", "-m", "init")

	// Modify README (with whitespace diff test too), rename+modify old.go -> new.go,
	// delete remove.txt, modify Chinese path, add staged new file, add untracked file, add binary file.
	writeFixtureFile(t, repo, "README.md", "line1\nline2   \nline3-changed\nline4\nline5-added\n")
	runGitFixture(t, repo, "mv", "internal/old.go", "internal/new.go")
	writeFixtureFile(t, repo, "internal/new.go", "package p\n\nfunc New() int { return 2 }\n")
	if err := os.Remove(filepath.Join(repo, "remove.txt")); err != nil {
		t.Fatal(err)
	}
	writeFixtureFile(t, repo, "中文目录/说明.txt", "第一行\n第二行已修改\n")
	writeFixtureFile(t, repo, "staged.go", "package staged\n")
	runGitFixture(t, repo, "add", "staged.go")
	writeFixtureFile(t, repo, "untracked/draft.md", "hello\nworld\n")
	writeFixtureFile(t, repo, "bin.dat", "abc\x00def")

	// Also verify .theone/diff-notes is completely ignored by git status!
	if _, err := reviewfs.WriteDiffNote(repo, "note-20261218-120000-11223344.md", "# Note\n", 5); err != nil {
		t.Fatal(err)
	}

	svc := NewService()
	status, err := svc.GetStatus(context.Background(), filepath.Join(repo, "internal"))
	if err != nil {
		t.Fatal(err)
	}
	if !status.IsRepo || status.Branch != "main" || status.HeadShort == "" || status.HeadMissing {
		t.Fatalf("unexpected status meta: %+v", status)
	}

	byPath := map[string]FileChange{}
	for _, ch := range status.Changes {
		if strings.Contains(ch.Path, ".theone") {
			t.Fatalf(".theone/diff-notes leaked into git status: %+v", ch)
		}
		byPath[ch.Path] = ch
	}
	if byPath["README.md"].Status != "modified" || byPath["README.md"].Additions != 3 || byPath["README.md"].Deletions != 2 {
		t.Fatalf("README change = %+v", byPath["README.md"])
	}
	if byPath["internal/new.go"].Status != "renamed" || byPath["internal/new.go"].OldPath != "internal/old.go" {
		t.Fatalf("renamed change = %+v", byPath["internal/new.go"])
	}
	if byPath["remove.txt"].Status != "deleted" {
		t.Fatalf("deleted change = %+v", byPath["remove.txt"])
	}
	if byPath["中文目录/说明.txt"].Status != "modified" {
		t.Fatalf("chinese path change = %+v", byPath["中文目录/说明.txt"])
	}
	if byPath["staged.go"].Status != "added" {
		t.Fatalf("staged added change = %+v", byPath["staged.go"])
	}
	if !byPath["untracked/draft.md"].Untracked || byPath["untracked/draft.md"].Status != "untracked" {
		t.Fatalf("untracked change = %+v", byPath["untracked/draft.md"])
	}

	// 1. Modified file with default whitespace vs ignore eol whitespace.
	readmeDiff, err := svc.GetFileDiff(context.Background(), repo, "README.md", DiffOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !readmeDiff.FullFile || len(readmeDiff.OldLines) != 4 || len(readmeDiff.NewLines) != 5 || len(readmeDiff.Hunks) == 0 {
		t.Fatalf("readme diff = %+v", readmeDiff)
	}
	readmeIgnoreEOL, err := svc.GetFileDiff(context.Background(), repo, "README.md", DiffOptions{IgnoreWhitespace: "eol"})
	if err != nil {
		t.Fatal(err)
	}
	if readmeIgnoreEOL.Additions >= readmeDiff.Additions {
		t.Fatalf("expected fewer additions with IgnoreWhitespace=eol: default=%d eol=%d", readmeDiff.Additions, readmeIgnoreEOL.Additions)
	}

	// 2. Renamed + modified file.
	renamedDiff, err := svc.GetFileDiff(context.Background(), repo, "internal/new.go", DiffOptions{OldPath: "internal/old.go"})
	if err != nil {
		t.Fatal(err)
	}
	if !renamedDiff.FullFile || renamedDiff.Status != "renamed" || renamedDiff.OldPath != "internal/old.go" || len(renamedDiff.Hunks) != 1 {
		t.Fatalf("renamed diff = %+v", renamedDiff)
	}

	// 3. Deleted file.
	delDiff, err := svc.GetFileDiff(context.Background(), repo, "remove.txt", DiffOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !delDiff.FullFile || delDiff.Status != "deleted" || len(delDiff.OldLines) != 2 || len(delDiff.NewLines) != 0 || delDiff.Deletions != 2 {
		t.Fatalf("deleted diff = %+v", delDiff)
	}

	// 4. Untracked file.
	untrackedDiff, err := svc.GetFileDiff(context.Background(), repo, "untracked/draft.md", DiffOptions{Untracked: true})
	if err != nil {
		t.Fatal(err)
	}
	if !untrackedDiff.FullFile || untrackedDiff.Status != "untracked" || len(untrackedDiff.NewLines) != 2 || untrackedDiff.Additions != 2 {
		t.Fatalf("untracked diff = %+v", untrackedDiff)
	}

	// 5. Binary file.
	binDiff, err := svc.GetFileDiff(context.Background(), repo, "bin.dat", DiffOptions{Untracked: true})
	if err != nil {
		t.Fatal(err)
	}
	if !binDiff.Binary || binDiff.Notice == "" {
		t.Fatalf("binary diff = %+v", binDiff)
	}

	// 6. Chinese path diff.
	cnDiff, err := svc.GetFileDiff(context.Background(), repo, "中文目录/说明.txt", DiffOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !cnDiff.FullFile || len(cnDiff.Hunks) != 1 || cnDiff.NewLines[1] != "第二行已修改" {
		t.Fatalf("chinese diff = %+v", cnDiff)
	}
}

func TestGetStatusHandlesNonRepoUnbornAndMissingGit(t *testing.T) {
	nonRepo := t.TempDir()
	svc := NewService()
	svc.LookPath = func(string) (string, error) { return "", errors.New("missing") }
	missingRes, err := svc.GetStatus(context.Background(), nonRepo)
	if err != nil || missingRes.IsRepo || !missingRes.GitMissing {
		t.Fatalf("missing git = %+v err=%v", missingRes, err)
	}

	requireGit(t)
	svc = NewService()
	nonRepoRes, err := svc.GetStatus(context.Background(), nonRepo)
	if err != nil || nonRepoRes.IsRepo || nonRepoRes.GitMissing {
		t.Fatalf("non-repo = %+v err=%v", nonRepoRes, err)
	}

	// Unborn repo (git init, no commits yet).
	unborn := t.TempDir()
	runGitFixture(t, unborn, "init", "-b", "main")
	writeFixtureFile(t, unborn, "first.txt", "hello\n")
	unbornRes, err := svc.GetStatus(context.Background(), unborn)
	if err != nil || !unbornRes.IsRepo || !unbornRes.HeadMissing || len(unbornRes.Changes) != 1 {
		t.Fatalf("unborn status = %+v err=%v", unbornRes, err)
	}
	firstDiff, err := svc.GetFileDiff(context.Background(), unborn, "first.txt", DiffOptions{Untracked: true})
	if err != nil || !firstDiff.FullFile || firstDiff.Additions != 1 {
		t.Fatalf("unborn diff = %+v err=%v", firstDiff, err)
	}
}

func TestCleanRelPathRejectsTraversal(t *testing.T) {
	for _, bad := range []string{"", "../secret.txt", "a/../../b", "/etc/passwd", `C:\Windows\win.ini`, "foo\x00bar"} {
		if _, err := cleanRelPath(bad); err == nil {
			t.Fatalf("unsafe rel path %q accepted", bad)
		}
	}
	got, err := cleanRelPath(`dir\sub\file.go`)
	if err != nil || got != "dir/sub/file.go" {
		t.Fatalf("normalized = %q err=%v", got, err)
	}
}

func TestLargeFileFallsBackToHunkLines(t *testing.T) {
	requireGit(t)
	repo := t.TempDir()
	runGitFixture(t, repo, "init", "-b", "main")
	var sb strings.Builder
	for i := 0; i < 6000; i++ {
		sb.WriteString("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuvwxyz!!\n")
	}
	base := sb.String() // ~600 KiB > MaxFullFileBytes (512 KiB)
	writeFixtureFile(t, repo, "big.txt", base)
	runGitFixture(t, repo, "add", "big.txt")
	runGitFixture(t, repo, "commit", "-m", "big")

	updated := strings.Replace(base, "0123456789", "UPDATED123", 1)
	writeFixtureFile(t, repo, "big.txt", updated)

	svc := NewService()
	diff, err := svc.GetFileDiff(context.Background(), repo, "big.txt", DiffOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if diff.FullFile || diff.TooLarge || len(diff.Hunks) != 1 || len(diff.Hunks[0].Lines) == 0 {
		t.Fatalf("expected large-file hunk fallback, got full=%v tooLarge=%v hunks=%d", diff.FullFile, diff.TooLarge, len(diff.Hunks))
	}
}

func TestLiteralPathspecsGlobCharsAndLeadingSpaceFilenames(t *testing.T) {
	requireGit(t)
	repo := t.TempDir()
	runGitFixture(t, repo, "init", "-b", "main")
	writeFixtureFile(t, repo, "[id].ts", "export const id = 1;\n")
	writeFixtureFile(t, repo, "i.ts", "export const i = 1;\n")
	writeFixtureFile(t, repo, "name.txt", "clean\n")
	writeFixtureFile(t, repo, " name.txt", "old-space\n")
	runGitFixture(t, repo, "add", ".")
	runGitFixture(t, repo, "commit", "-m", "init")

	writeFixtureFile(t, repo, "[id].ts", "export const id = 2;\n")
	writeFixtureFile(t, repo, "i.ts", "export const i = 2;\nexport const extra = 3;\n")
	writeFixtureFile(t, repo, " name.txt", "new-space\n")

	svc := NewService()
	idDiff, err := svc.GetFileDiff(context.Background(), repo, "[id].ts", DiffOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if idDiff.Additions != 1 || idDiff.Deletions != 1 || len(idDiff.Hunks) != 1 {
		t.Fatalf("[id].ts diff leaked other paths: %+v", idDiff)
	}

	spaceDiff, err := svc.GetFileDiff(context.Background(), repo, " name.txt", DiffOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if spaceDiff.Path != " name.txt" || spaceDiff.Additions != 1 || len(spaceDiff.NewLines) != 1 || spaceDiff.NewLines[0] != "new-space" {
		t.Fatalf("leading space diff read wrong file: %+v", spaceDiff)
	}
}

func TestStagedDeleteRecreatedShowsWorktreeContent(t *testing.T) {
	requireGit(t)
	repo := t.TempDir()
	runGitFixture(t, repo, "init", "-b", "main")
	writeFixtureFile(t, repo, "recreate.txt", "old-1\nold-2\n")
	writeFixtureFile(t, repo, "same.txt", "same-1\nsame-2\n")
	runGitFixture(t, repo, "add", ".")
	runGitFixture(t, repo, "commit", "-m", "init")

	runGitFixture(t, repo, "rm", "recreate.txt", "same.txt")
	writeFixtureFile(t, repo, "recreate.txt", "new-1\nnew-2\n")
	writeFixtureFile(t, repo, "same.txt", "same-1\nsame-2\n")

	svc := NewService()
	status, err := svc.GetStatus(context.Background(), repo)
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]FileChange{}
	for _, ch := range status.Changes {
		byPath[ch.Path] = ch
	}
	if !byPath["recreate.txt"].Recreated || byPath["recreate.txt"].Additions != 2 || byPath["recreate.txt"].Deletions != 2 {
		t.Fatalf("recreate status = %+v", byPath["recreate.txt"])
	}
	if !byPath["same.txt"].Recreated || byPath["same.txt"].Additions != 0 || byPath["same.txt"].Deletions != 0 {
		t.Fatalf("same-content recreate status = %+v", byPath["same.txt"])
	}

	diff, err := svc.GetFileDiff(context.Background(), repo, "recreate.txt", DiffOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !diff.FullFile || diff.Additions != 2 || diff.Deletions != 2 || len(diff.Hunks) != 1 || diff.Hunks[0].NewCount != 2 {
		t.Fatalf("recreate diff missed worktree content: %+v", diff)
	}

	sameDiff, err := svc.GetFileDiff(context.Background(), repo, "same.txt", DiffOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !sameDiff.FullFile || len(sameDiff.Hunks) != 0 || sameDiff.Additions != 0 || sameDiff.Deletions != 0 {
		t.Fatalf("same-content recreate diff = %+v", sameDiff)
	}
}

func TestHeadShowErrorDoesNotDegradeToAddedFile(t *testing.T) {
	// Fake git wrapper that succeeds for rev-parse & ls-tree, then fails on `show`
	// with exit code 128 to simulate object corruption / read error.
	repo := t.TempDir()
	writeFixtureFile(t, repo, "target.txt", "current\n")
	fakeBin := filepath.Join(t.TempDir(), "fake-git.cmd")
	script := "@echo off\r\n" +
		"echo %* | findstr /C:\"rev-parse --show-toplevel\" >nul && (echo " + repo + "& exit /b 0)\r\n" +
		"echo %* | findstr /C:\"rev-parse --verify\" >nul && exit /b 0\r\n" +
		"echo %* | findstr /C:\"rev-parse --short\" >nul && (echo abc1234& exit /b 0)\r\n" +
		"echo %* | findstr /C:\"symbolic-ref\" >nul && (echo main& exit /b 0)\r\n" +
		"echo %* | findstr /C:\"ls-tree\" >nul && (echo 100644 blob deadbeef\ttarget.txt& exit /b 0)\r\n" +
		"echo %* | findstr /C:\"show HEAD:target.txt\" >nul && (echo fatal: bad object >&2 & exit /b 128)\r\n" +
		"exit /b 1\r\n"
	if err := os.WriteFile(fakeBin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	svc := NewService()
	svc.LookPath = func(string) (string, error) { return fakeBin, nil }
	_, err := svc.GetFileDiff(context.Background(), repo, "target.txt", DiffOptions{})
	if err == nil || !strings.Contains(err.Error(), "读取 HEAD 基线文件失败") {
		t.Fatalf("expected explicit HEAD read error, got err=%v", err)
	}
}

func TestLargeFallbackCapsRenderedLineCount(t *testing.T) {
	requireGit(t)
	repo := t.TempDir()
	runGitFixture(t, repo, "init", "-b", "main")
	var oldSB, newSB strings.Builder
	for i := 0; i < 16000; i++ {
		oldSB.WriteString("old-short-line\n")
		newSB.WriteString("new-short-line\n")
	}
	writeFixtureFile(t, repo, "huge-diff.txt", oldSB.String())
	runGitFixture(t, repo, "add", "huge-diff.txt")
	runGitFixture(t, repo, "commit", "-m", "huge")
	writeFixtureFile(t, repo, "huge-diff.txt", newSB.String())

	svc := NewService()
	diff, err := svc.GetFileDiff(context.Background(), repo, "huge-diff.txt", DiffOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !diff.TooLarge || len(diff.Hunks) != 0 {
		t.Fatalf("expected TooLarge cap on 32k fallback diff lines, got tooLarge=%v hunks=%d", diff.TooLarge, len(diff.Hunks))
	}
}

func makeSeededLargeText(seed uint32, lines int) string {
	var sb strings.Builder
	sb.Grow(lines * 900)
	const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	x := seed*2654435761 + 1
	for i := 0; i < lines; i++ {
		for j := 0; j < 896; j++ {
			x = x*1664525 + 1013904223
			sb.WriteByte(alphabet[(x>>16)%uint32(len(alphabet))])
		}
		sb.WriteByte('\n')
	}
	return sb.String()
}

func TestLargeRenamedRewrittenFileKeepsBothSidesRegardlessOfSortOrder(t *testing.T) {
	requireGit(t)
	baseA := makeSeededLargeText(101, 600)    // ~538 KiB > MaxFullFileBytes
	rewriteA := makeSeededLargeText(202, 600) // ~0% similarity rewrite
	baseZ := makeSeededLargeText(303, 600)
	rewriteZ := makeSeededLargeText(404, 600)
	highSimBase := makeSeededLargeText(505, 600)
	highSimNew := "MODIFIED-FIRST-LINE" + highSimBase[19:]

	repo := t.TempDir()
	runGitFixture(t, repo, "init", "-b", "main")
	writeFixtureFile(t, repo, "a-before.txt", baseA)
	writeFixtureFile(t, repo, "z-original.txt", baseZ)
	writeFixtureFile(t, repo, "high-old.txt", highSimBase)
	runGitFixture(t, repo, "add", ".")
	runGitFixture(t, repo, "commit", "-m", "large rename base")

	runGitFixture(t, repo, "mv", "a-before.txt", "z-after.txt")
	writeFixtureFile(t, repo, "z-after.txt", rewriteA)
	runGitFixture(t, repo, "mv", "z-original.txt", "a-rewritten.txt")
	writeFixtureFile(t, repo, "a-rewritten.txt", rewriteZ)
	runGitFixture(t, repo, "mv", "high-old.txt", "high-new.txt")
	writeFixtureFile(t, repo, "high-new.txt", highSimNew)

	// Confirm raw `git diff -M` actually splits low-similarity renames into 2 sections.
	probe := exec.Command("git", "diff", "-M", "HEAD", "--", "a-before.txt", "z-after.txt")
	probe.Dir = repo
	rawDiff, err := probe.Output()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(rawDiff), "diff --git ") != 2 {
		t.Fatalf("expected raw git diff -M to split low-similarity rename into 2 sections, got %d", strings.Count(string(rawDiff), "diff --git "))
	}

	svc := NewService()
	status, err := svc.GetStatus(context.Background(), repo)
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]FileChange{}
	for _, ch := range status.Changes {
		byPath[ch.Path] = ch
	}

	for _, tc := range []struct {
		newPath, oldPath string
		wantAdd, wantDel int
	}{
		{"z-after.txt", "a-before.txt", 600, 600},
		{"a-rewritten.txt", "z-original.txt", 600, 600},
		{"high-new.txt", "high-old.txt", 1, 1},
	} {
		ch := byPath[tc.newPath]
		if ch.Status != "renamed" || ch.OldPath != tc.oldPath || ch.Additions != tc.wantAdd || ch.Deletions != tc.wantDel {
			t.Fatalf("status[%s] = %+v, want renamed(%s) +%d/-%d", tc.newPath, ch, tc.oldPath, tc.wantAdd, tc.wantDel)
		}
		diff, err := svc.GetFileDiff(context.Background(), repo, tc.newPath, DiffOptions{OldPath: tc.oldPath})
		if err != nil {
			t.Fatalf("GetFileDiff(%s): %v", tc.newPath, err)
		}
		if diff.TooLarge || diff.FullFile || diff.Additions != tc.wantAdd || diff.Deletions != tc.wantDel || len(diff.Hunks) == 0 {
			t.Fatalf("diff[%s] = full:%v tooLarge:%v +%d/-%d hunks:%d", tc.newPath, diff.FullFile, diff.TooLarge, diff.Additions, diff.Deletions, len(diff.Hunks))
		}
	}
}

func TestLargeStagedDeleteRecreatedStatusMatchesDiff(t *testing.T) {
	requireGit(t)
	base := makeSeededLargeText(606, 600) // ~538 KiB > MaxFullFileBytes
	edited := "Z" + base[1:]

	repo := t.TempDir()
	runGitFixture(t, repo, "init", "-b", "main")
	writeFixtureFile(t, repo, "same-big.txt", base)
	writeFixtureFile(t, repo, "edit-big.txt", base)
	runGitFixture(t, repo, "add", ".")
	runGitFixture(t, repo, "commit", "-m", "big recreate base")

	runGitFixture(t, repo, "rm", "same-big.txt", "edit-big.txt")
	writeFixtureFile(t, repo, "same-big.txt", base)
	writeFixtureFile(t, repo, "edit-big.txt", edited)

	svc := NewService()
	status, err := svc.GetStatus(context.Background(), repo)
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]FileChange{}
	for _, ch := range status.Changes {
		byPath[ch.Path] = ch
	}
	if !byPath["same-big.txt"].Recreated || byPath["same-big.txt"].Additions != 0 || byPath["same-big.txt"].Deletions != 0 {
		t.Fatalf("same-big status = %+v, want Recreated +0/-0", byPath["same-big.txt"])
	}
	if !byPath["edit-big.txt"].Recreated || byPath["edit-big.txt"].Additions != 1 || byPath["edit-big.txt"].Deletions != 1 {
		t.Fatalf("edit-big status = %+v, want Recreated +1/-1", byPath["edit-big.txt"])
	}

	editDiff, err := svc.GetFileDiff(context.Background(), repo, "edit-big.txt", DiffOptions{Recreated: true})
	if err != nil || editDiff.Additions != 1 || editDiff.Deletions != 1 {
		t.Fatalf("edit-big diff = %+v err=%v", editDiff, err)
	}
}
