package state

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

type ReviewRule struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Text string `json:"text"`
}
type ReviewDefault struct {
	Provider string `json:"provider"`
	Model    string `json:"model,omitempty"`
	Effort   string `json:"effort,omitempty"`
}
type ReviewSession struct {
	ID           string `json:"id"`
	ParentID     string `json:"parentId"`
	ParentName   string `json:"parentName"`
	RuntimeToken string `json:"runtimeToken"`
	ChildID      string `json:"childId"`
	Dir          string `json:"dir"`
	Provider     string `json:"provider"`
	Model        string `json:"model"`
	Effort       string `json:"effort"`
	Requirement  string `json:"requirement"`
	Handoff      string `json:"handoff,omitempty"`
	ReportID     string `json:"reportId,omitempty"`
	ReportPath   string `json:"reportPath,omitempty"`
	CreatedAt    string `json:"createdAt"`
}
type ReviewReport struct {
	ID        string `json:"id"`
	ReviewID  string `json:"reviewId"`
	Body      string `json:"body"`
	Source    string `json:"source"`
	SourceID  string `json:"sourceId,omitempty"`
	Hash      string `json:"hash"`
	CreatedAt string `json:"createdAt"`
}
type ReviewState struct {
	Rules          []ReviewRule             `json:"rules"`
	Sessions       []ReviewSession          `json:"sessions"`
	Defaults       map[string]ReviewDefault `json:"defaults,omitempty"`
	Deletions      []ReviewDeletion         `json:"deletions,omitempty"`
	Reports        []ReviewReport           `json:"reports,omitempty"`
	LegacyFeedback json.RawMessage          `json:"feedback,omitempty"`
}

func ReviewTextHash(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

func validReviewText(text string, limit int) bool {
	return strings.TrimSpace(text) != "" && len(text) <= limit && utf8.ValidString(text) && !strings.ContainsRune(text, 0)
}

func reviewExists(doc *ReviewState, id string) bool {
	for _, rec := range doc.Sessions {
		if rec.ID == id {
			return true
		}
	}
	return false
}

func selectReviewReport(doc *ReviewState, reviewID, reportID string) {
	for i := range doc.Sessions {
		if doc.Sessions[i].ID == reviewID {
			doc.Sessions[i].ReportID = reportID
		}
	}
}

var reviewID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

func (s *Store) reviewsLocked() (ReviewState, error) {
	doc := ReviewState{Rules: []ReviewRule{}, Sessions: []ReviewSession{}}
	_, err := loadJSON(filepath.Join(s.dir, "reviews.json"), &doc)
	if doc.Rules == nil {
		doc.Rules = []ReviewRule{}
	}
	if doc.Sessions == nil {
		doc.Sessions = []ReviewSession{}
	}
	return doc, err
}
func (s *Store) Reviews() (ReviewState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.reviewsLocked()
}

// ReviewDispatchSnapshot is used by the directory-driven worker. On
// Windows a reader of the old file can otherwise block MoveFileEx, even
// with delete sharing. Take the existing document lease for the short
// read only; this does not claim the dispatch lease or keep a lock idle.
func (s *Store) ReviewDispatchSnapshot() (ReviewState, error) {
	doc, err := readDocumentSnapshot(s, ".reviews.lock", s.reviewsLocked)
	if err != nil {
		return ReviewState{Rules: []ReviewRule{}, Sessions: []ReviewSession{}}, err
	}
	return doc, nil
}
func (s *Store) mutateReviews(fn func(*ReviewState) error) error {
	return updateJSONDocument(s, ".reviews.lock", "reviews.json", s.reviewsLocked, fn)
}
func (s *Store) PutReviewRule(rule ReviewRule) error {
	rule.Name = strings.TrimSpace(rule.Name)
	if !reviewID.MatchString(rule.ID) || rule.Name == "" || len(rule.Name) > 240 || strings.TrimSpace(rule.Text) == "" || len(rule.Text) > 16<<10 || strings.ContainsRune(rule.Text, 0) {
		return errors.New("审核要求名称或内容无效（内容最多16 KiB）")
	}
	return s.mutateReviews(func(doc *ReviewState) error {
		for i, v := range doc.Rules {
			if v.ID == rule.ID {
				doc.Rules[i] = rule
				return nil
			}
		}
		if len(doc.Rules) >= 100 {
			return errors.New("常用审核要求最多100条")
		}
		doc.Rules = append(doc.Rules, rule)
		return nil
	})
}
func (s *Store) DeleteReviewRule(id string) error {
	return s.mutateReviews(func(doc *ReviewState) error {
		rules := doc.Rules[:0]
		for _, v := range doc.Rules {
			if v.ID != id {
				rules = append(rules, v)
			}
		}
		doc.Rules = rules
		return nil
	})
}
func (s *Store) PutReviewDefault(sourceProvider string, pref ReviewDefault) error {
	sourceProvider = strings.TrimSpace(sourceProvider)
	pref.Provider = strings.TrimSpace(pref.Provider)
	pref.Model = strings.TrimSpace(pref.Model)
	pref.Effort = strings.TrimSpace(pref.Effort)
	if !reviewID.MatchString(sourceProvider) || !reviewID.MatchString(pref.Provider) ||
		len(pref.Model) > 160 || strings.ContainsAny(pref.Model, "\x00\r\n") ||
		len(pref.Effort) > 32 || strings.ContainsAny(pref.Effort, "\x00\r\n") {
		return errors.New("审核默认配置无效")
	}
	return mutateJSONDocument(s, ".reviews.lock", "reviews.json", s.reviewsLocked, func(doc *ReviewState) (bool, error) {
		if doc.Defaults == nil {
			doc.Defaults = make(map[string]ReviewDefault)
		}
		if cur, ok := doc.Defaults[sourceProvider]; ok && cur == pref {
			return false, nil
		}
		doc.Defaults[sourceProvider] = pref
		return true, nil
	})
}
func (s *Store) PutReviewSession(rec ReviewSession) error {
	if !reviewID.MatchString(rec.ID) || rec.ParentID == "" || rec.RuntimeToken == "" || rec.Dir == "" || strings.TrimSpace(rec.Requirement) == "" || len(rec.Requirement) > 16<<10 || strings.ContainsRune(rec.Requirement, 0) || len(rec.Handoff) > 32<<10 || strings.ContainsRune(rec.Handoff, 0) {
		return errors.New("审核会话记录无效")
	}
	return s.mutateReviews(func(doc *ReviewState) error {
		for _, v := range doc.Sessions {
			if v.ID == rec.ID {
				return errors.New("审核会话已存在")
			}
		}
		doc.Sessions = append(doc.Sessions, rec)
		return nil
	})
}
func (s *Store) DeleteReviewSession(id string) error {
	return s.mutateReviews(func(doc *ReviewState) error {
		for _, op := range doc.Deletions {
			if op.ReviewID == id {
				return errors.New("审核删除状态待核验，暂不移除记录")
			}
		}
		records := doc.Sessions[:0]
		for _, v := range doc.Sessions {
			if v.ID != id {
				records = append(records, v)
			}
		}
		doc.Sessions = records
		return nil
	})
}
func (s *Store) BindReviewRuntime(token, key string) error {
	// Ordinary runtime updates do not create a new document or rewrite it.
	doc, err := s.Reviews()
	if err != nil {
		return err
	}
	found := false
	for _, v := range doc.Sessions {
		if v.RuntimeToken == token && v.ChildID == "" {
			found = true
			break
		}
	}
	if !found {
		return nil
	}
	return s.mutateReviews(func(doc *ReviewState) error {
		for i, v := range doc.Sessions {
			if v.RuntimeToken == token && v.ChildID == "" {
				doc.Sessions[i].ChildID = key
			}
		}
		return nil
	})
}

// Reports are immutable snapshots. Re-reading identical native output reuses
// the existing version.
func (s *Store) PutReviewReport(report ReviewReport) (ReviewReport, error) {
	report, _, err := s.putReviewReport(report, nil)
	return report, err
}

// PublishReviewReport is the automatic, version-confirmed delivery boundary.
// Unlike deliberate manual selection it never reselects a historical report.
func (s *Store) PublishReviewReport(expected ReviewSession, report ReviewReport) (ReviewReport, bool, error) {
	return s.putReviewReport(report, &expected)
}

func (s *Store) putReviewReport(report ReviewReport, expected *ReviewSession) (ReviewReport, bool, error) {
	if !reviewID.MatchString(report.ID) || !validReviewText(report.Body, 64<<10) || len(report.SourceID) > 512 || len(report.Source) > 80 {
		return ReviewReport{}, false, errors.New("审核报告为空、过长或格式无效（最多64 KiB）")
	}
	report.Hash = ReviewTextHash(report.Body)
	added := false
	err := mutateJSONDocument(s, ".reviews.lock", "reviews.json", s.reviewsLocked, func(doc *ReviewState) (bool, error) {
		if expected != nil {
			matched := false
			for _, rec := range doc.Sessions {
				matched = matched || rec.ID == report.ReviewID && rec.ID == expected.ID && rec.ParentID == expected.ParentID &&
					rec.RuntimeToken == expected.RuntimeToken && rec.Provider == expected.Provider && rec.Dir == expected.Dir &&
					rec.ReportPath == expected.ReportPath
			}
			for _, op := range doc.Deletions {
				if op.ReviewID == report.ReviewID {
					report = ReviewReport{}
					return false, nil
				}
			}
			if !matched {
				report = ReviewReport{}
				return false, nil
			}
		}
		if !reviewExists(doc, report.ReviewID) {
			return false, errors.New("审核会话不存在")
		}
		versions := 0
		for _, old := range doc.Reports {
			if old.ReviewID == report.ReviewID {
				versions++
				if old.Hash == report.Hash && (expected != nil || old.SourceID == report.SourceID) {
					report = old
					if expected != nil {
						return false, nil
					}
					selectReviewReport(doc, report.ReviewID, report.ID)
					return true, nil
				}
			}
			if old.ID == report.ID {
				return false, errors.New("报告标识已存在，不能覆盖历史版本")
			}
		}
		if versions >= 50 {
			return false, errors.New("每个审核最多保存50版报告")
		}
		doc.Reports = append(doc.Reports, report)
		selectReviewReport(doc, report.ReviewID, report.ID)
		added = true
		return true, nil
	})
	return report, added && err == nil, err
}
