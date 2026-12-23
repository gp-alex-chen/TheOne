package reviewtool

import (
	"strings"
	"testing"
)

func TestReviewToolRejectsInvalidArgumentsAndRoutingOverrides(t *testing.T) {
	for _, raw := range []string{
		"null", "[]", "{} {}", `{"feedback":null}`, `{"target":"other"}`, `{"path":"file"}`, `{"action":"resolve"}`,
		`{"feedback":"a","feedback":"b"}`, `{"feedback":null,"feedback":"ok"}`, `{"instruction":"` + strings.Repeat("x", 4097) + `"}`, `{"feedback":"\u0000"}`,
	} {
		if _, err := Parse([]byte(raw)); err == nil {
			t.Fatal("accepted malformed or out-of-scope request", raw)
		}
	}
	for _, raw := range []string{"{}", "{\"feedback\":\"中文\",\"instruction\":\"核对\"}"} {
		if _, err := Parse([]byte(raw)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestParseDraftValidatesScopeAndLimits(t *testing.T) {
	invalid := []string{
		"",
		"null",
		"[]",
		"{}",
		`{"requirement":"   "}`,
		`{"requirement":null}`,
		`{"requirement":"ok"} {}`,
		`{"requirement":"a","requirement":"b"}`,
		`{"requirement":null,"requirement":"ok"}`,
		`{"requirement":"ok","parentId":"codex:1"}`,
		`{"requirement":"ok","dir":"C:/proj"}`,
		`{"requirement":"ok","provider":"codex"}`,
		`{"requirement":"ok","mode":"auto"}`,
		`{"requirement":"ok","handoff":"\u0000"}`,
		`{"requirement":"` + strings.Repeat("a", MaxRequirement+1) + `"}`,
		`{"requirement":"ok","handoff":"` + strings.Repeat("b", MaxHandoff+1) + `"}`,
	}
	for _, raw := range invalid {
		if _, err := ParseDraft([]byte(raw)); err == nil {
			t.Fatalf("accepted invalid draft payload: %s", raw)
		}
	}
	valid := []struct {
		raw  string
		want DraftRequest
	}{
		{
			raw:  "\ufeff{\"requirement\":\"  检查锁序与边界  \"}",
			want: DraftRequest{Requirement: "检查锁序与边界"},
		},
		{
			raw:  `{"requirement":"核对实现","handoff":"改动了 a.go","mode":"reuse"}`,
			want: DraftRequest{Requirement: "核对实现", Handoff: "改动了 a.go", Mode: "reuse"},
		},
		{
			raw:  `{"requirement":"新建审核","mode":"new"}`,
			want: DraftRequest{Requirement: "新建审核", Mode: "new"},
		},
	}
	for _, tc := range valid {
		got, err := ParseDraft([]byte(tc.raw))
		if err != nil {
			t.Fatalf("unexpected error for %s: %v", tc.raw, err)
		}
		if got != tc.want {
			t.Fatalf("got %+v, want %+v", got, tc.want)
		}
	}
}
