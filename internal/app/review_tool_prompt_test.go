package app

import (
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func TestReviewToolInstructionsAreScopedToSupportedReviewersAndParents(t *testing.T) {
	for _, parent := range []provider.ID{provider.Codex, provider.Antigravity} {
		for kind, want := range map[provider.ID]string{provider.Codex: "theone_review", provider.Antigravity: "THEONE_EXECUTABLE"} {
			_, _, rec, _ := reviewToolFixtureFor(t, parent, kind)
			text := reviewPublicationInstruction(rec, rec.ReportPath)
			if !strings.Contains(text, want) || !strings.Contains(text, "report.ready.json") || !strings.Contains(text, "授权") || !strings.Contains(text, "submitted") || strings.Contains(text, "resolve_report") || strings.Contains(text, "review resolve") {
				t.Fatal(parent, kind, text)
			}
			cont := reviewPublicationInstructionFor(rec, rec.ReportPath, true)
			if !strings.Contains(cont, want) || !strings.Contains(cont, "report.ready.json") || !strings.Contains(cont, "授权") || !strings.Contains(cont, "submitted") || strings.Contains(cont, "resolve_report") || strings.Contains(cont, "review resolve") {
				t.Fatal("continuation missing required contract:", parent, kind, cont)
			}
			if len(cont) >= len(text) {
				t.Fatalf("expected continuation instruction to be leaner than initial (%d >= %d)", len(cont), len(text))
			}
		}
	}
	for kind, want := range map[provider.ID]string{provider.Codex: "theone_review", provider.Antigravity: "THEONE_EXECUTABLE"} {
		_, _, rec, _ := reviewToolFixtureFor(t, provider.Codex, kind)
		rec.ParentID = "01900000-0000-7000-8000-000000000001"
		for _, cont := range []bool{false, true} {
			text := reviewPublicationInstructionFor(rec, rec.ReportPath, cont)
			if strings.Contains(text, want) {
				t.Fatal("unsupported Claude recipient prompted for auto-send:", cont, text)
			}
			if !strings.Contains(text, "审核结果与反馈") {
				t.Fatal("unsupported recipient missing manual feedback guidance:", cont, text)
			}
		}
	}
}
