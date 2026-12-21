//go:build windows

package gitdiff

import (
	"context"
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func makeTestJunction(t *testing.T, link, target string) {
	t.Helper()
	if err := os.Mkdir(link, 0o700); err != nil {
		t.Fatal(err)
	}
	sub, _ := windows.UTF16FromString(`\??\` + target)
	printName, _ := windows.UTF16FromString(target)
	data := make([]byte, 16+2*(len(sub)+len(printName)))
	binary.LittleEndian.PutUint32(data, 0xa0000003)
	binary.LittleEndian.PutUint16(data[4:], uint16(len(data)-8))
	binary.LittleEndian.PutUint16(data[10:], uint16((len(sub)-1)*2))
	binary.LittleEndian.PutUint16(data[12:], uint16(len(sub)*2))
	binary.LittleEndian.PutUint16(data[14:], uint16((len(printName)-1)*2))
	for i, v := range append(sub, printName...) {
		binary.LittleEndian.PutUint16(data[16+i*2:], v)
	}
	name, _ := windows.UTF16PtrFromString(link)
	handle, err := windows.CreateFile(name, windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(handle)
	var returned uint32
	if err = windows.DeviceIoControl(handle, windows.FSCTL_SET_REPARSE_POINT, &data[0], uint32(len(data)), nil, 0, &returned, nil); err != nil {
		t.Fatal(err)
	}
}

func TestReadWorkingFileSkipsDirectoryJunctionRedirectOutsideRepo(t *testing.T) {
	requireGit(t)
	repo := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("top-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGitFixture(t, repo, "init", "-b", "main")
	writeFixtureFile(t, repo, "ok.txt", "ok\n")
	runGitFixture(t, repo, "add", "ok.txt")
	runGitFixture(t, repo, "commit", "-m", "init")

	makeTestJunction(t, filepath.Join(repo, "linked"), outside)

	svc := NewService()
	res, err := svc.GetFileDiff(context.Background(), repo, "linked/secret.txt", DiffOptions{Untracked: true})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(res.Notice, "目录链接") || len(res.NewLines) != 0 {
		t.Fatalf("junction redirect was read instead of skipped: %+v", res)
	}
}

func windowsShortPath(path string) (string, error) {
	src, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", err
	}
	n, err := windows.GetShortPathName(src, nil, 0)
	if err != nil || n == 0 {
		return "", err
	}
	buf := make([]uint16, n)
	n, err = windows.GetShortPathName(src, &buf[0], n)
	if err != nil || n == 0 {
		return "", err
	}
	return windows.UTF16ToString(buf[:n]), nil
}

func TestCheckPathIgnoredHandlesWindowsCaseAndShortPath(t *testing.T) {
	requireGit(t)
	base := t.TempDir()
	repo := filepath.Join(base, "LongDirectoryNameForShortPathCheck")
	notesDir := filepath.Join(repo, ".theone", "diff-notes")
	if err := os.MkdirAll(notesDir, 0o755); err != nil {
		t.Fatal(err)
	}
	runGitFixture(t, repo, "init", "-b", "main")
	ignorePath := filepath.Join(notesDir, ".gitignore")
	if err := os.WriteFile(ignorePath, []byte("# comment only\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	variants := []string{strings.ToLower(repo)}
	if short, err := windowsShortPath(repo); err == nil && short != "" {
		variants = append(variants, short)
	}

	svc := NewService()
	for _, variant := range variants {
		target := filepath.Join(variant, ".theone", "diff-notes", "note-20261221-000000-deadbeef.md")
		ignored, isRepo, err := svc.CheckPathIgnored(context.Background(), variant, target)
		if err != nil || !isRepo || ignored {
			t.Fatalf("CheckPathIgnored(%q, %q) = ignored:%v isRepo:%v err:%v, want ignored:false isRepo:true", variant, target, ignored, isRepo, err)
		}
	}

	if err := os.WriteFile(ignorePath, []byte("*\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, variant := range variants {
		target := filepath.Join(variant, ".theone", "diff-notes", "note-20261221-000000-deadbeef.md")
		ignored, isRepo, err := svc.CheckPathIgnored(context.Background(), variant, target)
		if err != nil || !isRepo || !ignored {
			t.Fatalf("CheckPathIgnored(%q, %q) after * = ignored:%v isRepo:%v err:%v, want ignored:true isRepo:true", variant, target, ignored, isRepo, err)
		}
	}
}
