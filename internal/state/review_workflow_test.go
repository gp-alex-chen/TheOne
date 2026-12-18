package state

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func workflowStore(t *testing.T) *Store {
	t.Helper()
	s := NewStore(t.TempDir())
	if err := s.PutReviewSession(ReviewSession{ID: "review", ParentID: "parent", RuntimeToken: "child", Dir: t.TempDir(), Requirement: "check", Handoff: "original delivery"}); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestReviewReportVersionsAreImmutableAcrossRestart(t *testing.T) {
	s := workflowStore(t)
	r, err := s.PutReviewReport(ReviewReport{ID: "r1", ReviewID: "review", Body: "first report", Source: "native", SourceID: "turn1"})
	if err != nil {
		t.Fatal(err)
	}
	duplicate, err := s.PutReviewReport(ReviewReport{ID: "unused", ReviewID: "review", Body: r.Body, Source: "native", SourceID: "turn1"})
	if err != nil || duplicate.ID != r.ID {
		t.Fatalf("duplicate=%+v err=%v", duplicate, err)
	}
	if _, err = s.PutReviewReport(ReviewReport{ID: "r2", ReviewID: "review", Body: "new report", Source: "native", SourceID: "turn2"}); err != nil {
		t.Fatal(err)
	}
	restarted := NewStore(s.dir)
	doc, err := restarted.Reviews()
	if err != nil || len(doc.Reports) != 2 || doc.Reports[0].Body != "first report" || doc.Sessions[0].Handoff != "original delivery" {
		t.Fatalf("doc=%+v err=%v", doc, err)
	}
	if _, err = restarted.PutReviewReport(ReviewReport{ID: "unused-again", ReviewID: "review", Body: r.Body, Source: "native", SourceID: "turn1"}); err != nil {
		t.Fatal(err)
	}
	doc, _ = restarted.Reviews()
	if doc.Sessions[0].ReportID != r.ID || len(doc.Reports) != 2 {
		t.Fatalf("V1/V2/V1 selected wrong version: %+v", doc)
	}
}

func TestReviewPublicationConcurrentStoresCommitOneVersion(t *testing.T) {
	s := workflowStore(t)
	doc, err := s.Reviews()
	if err != nil || len(doc.Sessions) != 1 {
		t.Fatal(doc, err)
	}
	rec := doc.Sessions[0]
	type result struct {
		report ReviewReport
		added  bool
		err    error
	}
	start := make(chan struct{})
	results := make(chan result, 2)
	for i := range 2 {
		other := NewStore(s.dir)
		go func() {
			<-start
			report, added, err := other.PublishReviewReport(rec, ReviewReport{ID: fmt.Sprintf("result-%d", i), ReviewID: rec.ID, Body: "same confirmed content", SourceID: fmt.Sprintf("source-%d", i)})
			results <- result{report, added, err}
		}()
	}
	close(start)
	a, b := <-results, <-results
	if a.err != nil || b.err != nil || a.added == b.added || a.report.ID != b.report.ID {
		t.Fatalf("publication not atomically deduplicated: %+v %+v", a, b)
	}
	doc, err = NewStore(s.dir).Reviews()
	if err != nil || len(doc.Reports) != 1 || doc.Sessions[0].ReportID != a.report.ID {
		t.Fatal(doc, err)
	}
}

func TestReviewStatePreservesLegacyFeedbackOnUnrelatedMutation(t *testing.T) {
	dir := t.TempDir()
	seed := `{
  "rules": [],
  "sessions": [],
  "feedback": [
    {"id": "fb-legacy-1", "reviewId": "r1", "stage": "sent", "note": "keep lossless"}
  ]
}`
	path := filepath.Join(dir, "reviews.json")
	if err := os.WriteFile(path, []byte(seed), 0600); err != nil {
		t.Fatal(err)
	}
	s := NewStore(dir)
	if err := s.PutReviewRule(ReviewRule{ID: "rule-1", Name: "检查", Text: "核对变更"}); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		Rules    []ReviewRule `json:"rules"`
		Feedback []struct {
			ID       string `json:"id"`
			ReviewID string `json:"reviewId"`
			Stage    string `json:"stage"`
			Note     string `json:"note"`
		} `json:"feedback"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Rules) != 1 || parsed.Rules[0].ID != "rule-1" {
		t.Fatalf("rule mutation lost: %+v", parsed.Rules)
	}
	if len(parsed.Feedback) != 1 || parsed.Feedback[0].ID != "fb-legacy-1" || parsed.Feedback[0].Note != "keep lossless" {
		t.Fatalf("legacy feedback was stripped during unrelated write: %s", string(raw))
	}

	// Fresh stores without legacy feedback must omit the field.
	freshDir := t.TempDir()
	fresh := NewStore(freshDir)
	if err := fresh.PutReviewRule(ReviewRule{ID: "rule-fresh", Name: "默认", Text: "检查"}); err != nil {
		t.Fatal(err)
	}
	freshRaw, err := os.ReadFile(filepath.Join(freshDir, "reviews.json"))
	if err != nil {
		t.Fatal(err)
	}
	var freshMap map[string]any
	if err := json.Unmarshal(freshRaw, &freshMap); err != nil {
		t.Fatal(err)
	}
	if _, exists := freshMap["feedback"]; exists {
		t.Fatalf("fresh reviews.json unexpectedly emitted empty legacy feedback field: %s", string(freshRaw))
	}
}
