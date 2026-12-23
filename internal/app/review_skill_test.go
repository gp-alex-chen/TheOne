package app

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

const validSkillFixture = "---\r\nname: theone-review\r\ndescription: >-\r\n  审核测试多行描述\r\n  第二行说明\r\n---\r\n\r\n# TheOne 审核\r\n"

func reviewSkillTestApp(t *testing.T, handler http.HandlerFunc) (*App, string, *httptest.Server) {
	t.Helper()
	a, _, _, _ := testApp(t)
	home := t.TempDir()
	a.review.skillHomeDirFn = func() (string, error) { return home, nil }
	var srv *httptest.Server
	if handler != nil {
		srv = httptest.NewServer(handler)
		t.Cleanup(srv.Close)
		a.review.skillRawURL = srv.URL + "/SKILL.md"
		a.review.skillPageURL = "https://github.com/gp-alex-chen/TheOne/blob/main/.agents/skills/theone-review/SKILL.md"
		a.review.skillHTTPClient = srv.Client()
	}
	return a, home, srv
}

func TestReviewSkillStateReadOnlyNeverHitsNetwork(t *testing.T) {
	var hits atomic.Int32
	a, home, _ := reviewSkillTestApp(t, func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(validSkillFixture))
	})

	state, err := a.GetReviewSkillState()
	if err != nil {
		t.Fatal(err)
	}
	if hits.Load() != 0 {
		t.Fatalf("GetReviewSkillState must never touch network, hits=%d", hits.Load())
	}
	if state.RemoteFetched || state.RemoteContent != "" || state.RemoteSHA256 != "" {
		t.Fatalf("unexpected remote state before fetch: %+v", state)
	}
	if len(state.Targets) != 3 {
		t.Fatalf("expected 3 targets, got %+v", state.Targets)
	}
	wantPaths := map[string]string{
		"antigravity": filepath.Join(home, ".gemini", "config", "skills", "theone-review", "SKILL.md"),
		"claude":      filepath.Join(home, ".claude", "skills", "theone-review", "SKILL.md"),
		"codex":       filepath.Join(home, ".codex", "skills", "theone-review", "SKILL.md"),
	}
	for _, target := range state.Targets {
		if target.Installed || target.Conflict || target.Path != wantPaths[target.Provider] {
			t.Fatalf("unexpected target %+v (want path %s)", target, wantPaths[target.Provider])
		}
	}

	// Installing without prior fetch must fail cleanly without touching disk or network.
	if _, err := a.InstallReviewSkill("antigravity", "deadbeef", ""); err == nil {
		t.Fatal("expected install before fetch to be rejected")
	}
	if hits.Load() != 0 {
		t.Fatalf("failed install unexpectedly hit network, hits=%d", hits.Load())
	}
}

func TestReviewSkillFetchPreviewInstallDiffAndUninstallLifecycle(t *testing.T) {
	body := "\ufeff" + validSkillFixture
	a, home, _ := reviewSkillTestApp(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(body))
	})

	// Seed an outdated valid theone-review copy in claude and a sibling skill that must remain untouched.
	claudeDir := filepath.Join(home, ".claude", "skills")
	oldClaude := filepath.Join(claudeDir, "theone-review", "SKILL.md")
	siblingSkill := filepath.Join(claudeDir, "other-skill", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(oldClaude), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(siblingSkill), 0o700); err != nil {
		t.Fatal(err)
	}
	oldClaudeBody := "---\nname: theone-review\n---\nold\n"
	if err := os.WriteFile(oldClaude, []byte(oldClaudeBody), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(siblingSkill, []byte("keep me"), 0o600); err != nil {
		t.Fatal(err)
	}

	fetched, err := a.FetchReviewSkillFromGitHub()
	if err != nil {
		t.Fatal(err)
	}
	if !fetched.RemoteFetched || fetched.RemoteSHA256 == "" || strings.Contains(fetched.RemoteContent, "\r\n") || !strings.HasPrefix(fetched.RemoteContent, "---\nname: theone-review\n") {
		t.Fatalf("unexpected fetched state: %+v", fetched)
	}
	var claudeLocalHash string
	for _, target := range fetched.Targets {
		if target.Provider == "claude" {
			if !target.Installed || target.Conflict || target.MatchesRemote || target.SHA256 == "" {
				t.Fatalf("expected outdated claude target, got %+v", target)
			}
			claudeLocalHash = target.SHA256
		}
		if target.Provider == "antigravity" && (target.Installed || target.Conflict) {
			t.Fatalf("expected uninstalled ag target, got %+v", target)
		}
	}

	// Mismatched remote hash, wrong local baseline hash, or unknown provider must be rejected.
	if _, err := a.InstallReviewSkill("antigravity", "wrong-hash", ""); err == nil {
		t.Fatal("expected mismatched expectedRemoteHash to be rejected")
	}
	if _, err := a.InstallReviewSkill("claude", fetched.RemoteSHA256, "wrong-local-hash"); err == nil {
		t.Fatal("expected mismatched expectedLocalHash to be rejected")
	}
	if _, err := a.InstallReviewSkill("claude", fetched.RemoteSHA256, ""); err == nil {
		t.Fatal("expected empty expectedLocalHash to reject existing file")
	}
	if _, err := a.InstallReviewSkill("unknown", fetched.RemoteSHA256, ""); err == nil {
		t.Fatal("expected unknown provider to be rejected")
	}

	// Install to Antigravity (fresh) and update Claude (with exact local baseline hash).
	if _, err := a.InstallReviewSkill("antigravity", fetched.RemoteSHA256, ""); err != nil {
		t.Fatal(err)
	}
	afterClaude, err := a.InstallReviewSkill("claude", fetched.RemoteSHA256, claudeLocalHash)
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range afterClaude.Targets {
		if target.Provider == "antigravity" || target.Provider == "claude" {
			if !target.Installed || !target.MatchesRemote || target.SHA256 != fetched.RemoteSHA256 {
				t.Fatalf("target not installed with reviewed content: %+v", target)
			}
			gotBytes, err := os.ReadFile(target.Path)
			if err != nil || string(gotBytes) != fetched.RemoteContent {
				t.Fatalf("written file mismatch for %s: err=%v", target.Provider, err)
			}
		}
		if target.Provider == "codex" && target.Installed {
			t.Fatalf("unselected codex target should remain uninstalled: %+v", target)
		}
	}

	// Uninstall with empty or wrong local hash must be rejected.
	if _, err := a.UninstallReviewSkill("claude", ""); err == nil {
		t.Fatal("expected uninstall without local hash to be rejected")
	}
	if _, err := a.UninstallReviewSkill("claude", "stale-hash"); err == nil {
		t.Fatal("expected uninstall with stale local hash to be rejected")
	}

	// Drop an extra user file inside claude/skills/theone-review and uninstall with exact hash:
	// SKILL.md is removed while the user's extra file and sibling skill remain intact.
	userExtra := filepath.Join(claudeDir, "theone-review", "notes.txt")
	if err := os.WriteFile(userExtra, []byte("user note"), 0o600); err != nil {
		t.Fatal(err)
	}
	afterUninstallClaude, err := a.UninstallReviewSkill("claude", fetched.RemoteSHA256)
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range afterUninstallClaude.Targets {
		if target.Provider == "claude" && target.Installed {
			t.Fatalf("expected claude uninstalled: %+v", target)
		}
	}
	if _, err := os.Stat(userExtra); err != nil {
		t.Fatalf("uninstall must not remove user extra files: %v", err)
	}
	if data, err := os.ReadFile(siblingSkill); err != nil || string(data) != "keep me" {
		t.Fatalf("uninstall damaged sibling skill: %q %v", string(data), err)
	}

	// Uninstalling AG (empty skill dir) removes both SKILL.md and empty theone-review dir.
	if _, err := a.UninstallReviewSkill("antigravity", fetched.RemoteSHA256); err != nil {
		t.Fatal(err)
	}
	agDir := filepath.Join(home, ".gemini", "config", "skills", "theone-review")
	if _, err := os.Stat(agDir); !os.IsNotExist(err) {
		t.Fatalf("expected empty skill dir to be removed, stat err=%v", err)
	}
}

func TestReviewSkillProtectsUnexpectedNewModifiedPersonalAndOversizedFiles(t *testing.T) {
	a, home, _ := reviewSkillTestApp(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(validSkillFixture))
	})
	fetched, err := a.FetchReviewSkillFromGitHub()
	if err != nil {
		t.Fatal(err)
	}

	// 1. Target was absent during preview, then a user file appears before install click -> must refuse to clobber.
	agFile := filepath.Join(home, ".gemini", "config", "skills", "theone-review", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(agFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(agFile, []byte("personal note"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := a.InstallReviewSkill("antigravity", fetched.RemoteSHA256, ""); err == nil {
		t.Fatal("fresh install clobbered file that appeared after preview")
	}
	if got, _ := os.ReadFile(agFile); string(got) != "personal note" {
		t.Fatalf("personal file modified: %q", string(got))
	}

	// 2. Unrecognized SKILL.md with `name: personal`, multiline plain-scalar continuation,
	// or invalid YAML syntax (unclosed description quote) are all marked conflict and never overwritten/uninstalled.
	claudeFile := filepath.Join(home, ".claude", "skills", "theone-review", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(claudeFile), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, badLocal := range []struct {
		label string
		body  string
	}{
		{"personal name", "---\nname: personal\n---\nhi\n"},
		{"multiline name continuation", "---\nname: theone-review\n  personal\ndescription: work\n---\nhi\n"},
		{"unclosed description quote", "---\nname: theone-review\ndescription: \"broken\n---\nhi\n"},
	} {
		if err := os.WriteFile(claudeFile, []byte(badLocal.body), 0o600); err != nil {
			t.Fatal(err)
		}
		st, err := a.GetReviewSkillState()
		if err != nil {
			t.Fatal(err)
		}
		for _, target := range st.Targets {
			if target.Provider == "claude" && (target.Installed || !target.Conflict || target.Error == "") {
				t.Fatalf("%s: expected conflict status, got %+v", badLocal.label, target)
			}
		}
		h := hashReviewSkillBytes([]byte(badLocal.body))
		if _, err := a.UninstallReviewSkill("claude", h); err == nil {
			t.Fatalf("%s: uninstall deleted non-theone-review/malformed file", badLocal.label)
		}
		if _, err := a.InstallReviewSkill("claude", fetched.RemoteSHA256, h); err == nil {
			t.Fatalf("%s: install overwrote non-theone-review/malformed file", badLocal.label)
		}
		if _, err := os.Stat(claudeFile); err != nil {
			t.Fatalf("%s: file vanished: %v", badLocal.label, err)
		}
	}

	// 3. Oversized SKILL.md (> 64 KiB) is marked conflict, cannot be overwritten or uninstalled.
	codexFile := filepath.Join(home, ".codex", "skills", "theone-review", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(codexFile), 0o700); err != nil {
		t.Fatal(err)
	}
	oversized := append([]byte("---\nname: theone-review\n---\n"), make([]byte, reviewSkillMaxBytes+10)...)
	if err := os.WriteFile(codexFile, oversized, 0o600); err != nil {
		t.Fatal(err)
	}

	st, err := a.GetReviewSkillState()
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range st.Targets {
		if target.Installed || !target.Conflict || target.Error == "" {
			t.Fatalf("expected conflict status for %s, got %+v", target.Provider, target)
		}
	}
	if _, err := a.UninstallReviewSkill("codex", hashReviewSkillBytes(oversized)); err == nil {
		t.Fatal("uninstall deleted oversized file")
	}
	if _, err := os.Stat(codexFile); err != nil {
		t.Fatalf("oversized file vanished: %v", err)
	}
}

func TestReviewSkillFetchRejectsMalformedAndSpoofedFrontmatterAndUntrustedHosts(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   []byte
	}{
		{name: "404 not found", status: http.StatusNotFound, body: []byte("404: Not Found")},
		{name: "empty body", status: http.StatusOK, body: nil},
		{name: "html page", status: http.StatusOK, body: []byte("<html><body>oops</body></html>")},
		{name: "wrong frontmatter name", status: http.StatusOK, body: []byte("---\nname: evil-skill\n---\nhi\n")},
		{name: "nested metadata name spoof", status: http.StatusOK, body: []byte("---\nmetadata:\n  name: theone-review\nname: other-skill\n---\nhi\n")},
		{name: "multiline description name spoof", status: http.StatusOK, body: []byte("---\ndescription: >-\n  name: theone-review\n---\nhi\n")},
		{name: "unclosed quote", status: http.StatusOK, body: []byte("---\nname: \"theone-review\n---\nhi\n")},
		{name: "multiline name continuation", status: http.StatusOK, body: []byte("---\nname: theone-review\n  personal\ndescription: work\n---\nhi\n")},
		{name: "unclosed description quote", status: http.StatusOK, body: []byte("---\nname: theone-review\ndescription: \"broken\n---\nhi\n")},
		{name: "duplicate conflicting name", status: http.StatusOK, body: []byte("---\nname: theone-review\nname: other-skill\n---\nhi\n")},
		{name: "nul byte", status: http.StatusOK, body: []byte("---\nname: theone-review\n---\n\x00")},
		{name: "invalid utf8", status: http.StatusOK, body: []byte{0xff, 0xfe, 0xfd}},
		{name: "too large", status: http.StatusOK, body: append([]byte("---\nname: theone-review\n---\n"), make([]byte, reviewSkillMaxBytes+10)...)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a, _, _ := reviewSkillTestApp(t, func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write(tc.body)
			})
			if _, err := a.FetchReviewSkillFromGitHub(); err == nil {
				t.Fatalf("expected %s to fail validation", tc.name)
			}
			state, err := a.GetReviewSkillState()
			if err != nil || state.RemoteFetched {
				t.Fatalf("failed fetch must not populate snapshot: %+v err=%v", state, err)
			}
		})
	}

	// Verify actual repository SKILL.md (with multiline description) passes strict validation.
	repoSkill, err := os.ReadFile(filepath.Join("..", "..", ".agents", "skills", "theone-review", "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := validateReviewSkillContent(repoSkill); err != nil {
		t.Fatalf("actual repository SKILL.md failed strict validation: %v", err)
	}

	// Verify host allowlist for redirects.
	for _, raw := range []string{
		"http://raw.githubusercontent.com/gp-alex-chen/TheOne/main/SKILL.md",
		"https://evil.example.com/SKILL.md",
		"https://raw.githubusercontent.com.evil.com/SKILL.md",
	} {
		u, _ := url.Parse(raw)
		if isAllowedSkillHost(u) {
			t.Fatalf("unexpectedly allowed untrusted url: %s", raw)
		}
	}
	for _, raw := range []string{
		"https://raw.githubusercontent.com/gp-alex-chen/TheOne/main/SKILL.md",
		"https://github.com/gp-alex-chen/TheOne/blob/main/SKILL.md",
		"https://objects.githubusercontent.com/some-blob",
	} {
		u, _ := url.Parse(raw)
		if !isAllowedSkillHost(u) {
			t.Fatalf("expected trusted github host to be allowed: %s", raw)
		}
	}
}

func TestReviewSkillRejectsNonDirectoryNonRegularAndWindowsJunction(t *testing.T) {
	a, home, _ := reviewSkillTestApp(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(validSkillFixture))
	})
	fetched, err := a.FetchReviewSkillFromGitHub()
	if err != nil {
		t.Fatal(err)
	}
	// 1. Make ~/.codex/skills a regular file instead of directory -> must fail cleanly.
	codexRoot := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexRoot, "skills"), []byte("not-a-dir"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := a.InstallReviewSkill("codex", fetched.RemoteSHA256, ""); err == nil {
		t.Fatal("expected non-directory skills path to fail")
	}
	// 2. Make ~/.claude/skills/theone-review/SKILL.md a directory -> must fail cleanly.
	badFile := filepath.Join(home, ".claude", "skills", "theone-review", "SKILL.md")
	if err := os.MkdirAll(badFile, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := a.InstallReviewSkill("claude", fetched.RemoteSHA256, ""); err == nil {
		t.Fatal("expected directory SKILL.md to fail install")
	}
	if _, err := a.UninstallReviewSkill("claude", fetched.RemoteSHA256); err == nil {
		t.Fatal("expected directory SKILL.md to fail uninstall")
	}
	// 3. Make ~/.gemini/config/skills/theone-review a Windows directory junction -> must be rejected by handle walk.
	outside := t.TempDir()
	agSkills := filepath.Join(home, ".gemini", "config", "skills")
	if err := os.MkdirAll(agSkills, 0o700); err != nil {
		t.Fatal(err)
	}
	junction := filepath.Join(agSkills, "theone-review")
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", junction, outside).CombinedOutput(); err != nil {
		t.Skipf("mklink /J unavailable: %v (%s)", err, string(out))
	}
	if _, err := a.InstallReviewSkill("antigravity", fetched.RemoteSHA256, ""); err == nil {
		t.Fatal("expected Windows directory junction to be rejected")
	}
	if _, err := os.Stat(filepath.Join(outside, "SKILL.md")); !os.IsNotExist(err) {
		t.Fatal("junction target was written to!")
	}
}
