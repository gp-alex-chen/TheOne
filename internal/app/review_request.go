package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
)

// ReviewDraftEvent carries a main-agent prepared review draft to the frontend,
// which opens the pre-filled confirmation modal and waits for human approval.
type ReviewDraftEvent struct {
	ParentID     string `json:"parentId"`
	RuntimeToken string `json:"runtimeToken"`
	ParentName   string `json:"parentName"`
	Dir          string `json:"dir"`
	Provider     string `json:"provider"`
	Requirement  string `json:"requirement"`
	Handoff      string `json:"handoff,omitempty"`
	Mode         string `json:"mode,omitempty"`
}

func (a *App) isReviewChildSession(key string) bool {
	if key == "" || a.store == nil {
		return false
	}
	doc, err := a.store.Reviews()
	if err != nil {
		return false
	}
	for _, rec := range doc.Sessions {
		if rec.ChildID == key || rec.RuntimeToken == key {
			return true
		}
	}
	return false
}

func (a *App) reviewRequestForLaunch(kind provider.ID, token string, ref *provider.SessionRef, dir string, launch *reviewLaunchOptions) reviewtool.DraftSubmit {
	if launch != nil {
		return nil
	}
	if kind != provider.Antigravity && kind != provider.Codex && kind != provider.Claude {
		return nil
	}
	if ref != nil {
		key, err := provider.EncodeKey(*ref)
		if err != nil || a.isReviewChildSession(key) {
			return nil
		}
	}
	return func(ctx context.Context, parent string, req reviewtool.DraftRequest, check func() error) reviewtool.Result {
		return a.submitReviewDraft(ctx, token, kind, dir, parent, req, check)
	}
}

func (a *App) prepareReviewRequestCLI(parent context.Context, kind provider.ID, token string, existingEnv []string, submit reviewtool.DraftSubmit) (map[string]string, func(), error) {
	if submit == nil || a.launch.startPTYFn != nil {
		return nil, nil, nil
	}
	var executable string
	for _, entry := range existingEnv {
		if path, ok := strings.CutPrefix(entry, "THEONE_AGY_HOST="); ok && path != "" {
			executable = path
		}
	}
	if executable == "" {
		if exe, err := os.Executable(); err == nil && filepath.IsAbs(exe) {
			executable = exe
		}
	}
	if executable == "" {
		return nil, nil, nil
	}
	ctx, cancel := context.WithCancel(parent)
	pipe, _, err := a.review.listenDraft(ctx, func(call context.Context, pid uint32, req reviewtool.DraftRequest) reviewtool.Result {
		sourceID, liveDir, check, resolveErr := a.resolveReviewRequestCaller(kind, token, pid, executable)
		if resolveErr != nil {
			return reviewtool.Result{Status: "rejected", Message: resolveErr.Error()}
		}
		return a.submitReviewDraft(call, token, kind, liveDir, sourceID, req, check)
	})
	if err != nil {
		cancel()
		return nil, nil, err
	}
	return map[string]string{
		"THEONE_EXECUTABLE":     executable,
		reviewtool.DraftPipeEnv: pipe,
	}, cancel, nil
}

func (a *App) attachReviewRequestCLI(parent context.Context, kind provider.ID, token string, spec *provider.LaunchSpec, submit reviewtool.DraftSubmit) error {
	if submit == nil || spec == nil || a.launch.startPTYFn != nil {
		return nil
	}
	hasTheoneExe := false
	for _, entry := range spec.Env {
		if strings.HasPrefix(strings.ToUpper(entry), "THEONE_EXECUTABLE=") {
			hasTheoneExe = true
		}
	}
	envMap, cancel, err := a.prepareReviewRequestCLI(parent, kind, token, spec.Env, submit)
	if err != nil || len(envMap) == 0 {
		return err
	}
	if !hasTheoneExe {
		spec.Env = append(spec.Env, "THEONE_EXECUTABLE="+envMap["THEONE_EXECUTABLE"])
	}
	spec.Env = append(spec.Env, reviewtool.DraftPipeEnv+"="+envMap[reviewtool.DraftPipeEnv])
	closeProvider := spec.Close
	spec.Close = func() {
		cancel()
		if closeProvider != nil {
			closeProvider()
		}
	}
	return nil
}

type codexReviewRequestCallerSource interface {
	ReviewRequestCaller(token string) (sessionID, dir string, sharedPID int, check func() error, err error)
}

func (a *App) resolveReviewRequestCaller(kind provider.ID, token string, clientPID uint32, executable string) (string, string, func() error, error) {
	if a.terms == nil {
		return "", "", nil, errors.New("终端管理器不可用")
	}
	ticket, err := a.terms.PrepareFileInput(token)
	if err != nil {
		return "", "", nil, err
	}
	termDir, _ := a.terms.Dir(token)
	switch kind {
	case provider.Antigravity:
		p, err := a.providers.Lookup(provider.Antigravity)
		if err != nil {
			return "", "", nil, err
		}
		source, ok := p.(interface {
			ReviewCaller(string, int, uint32) (string, func() error, error)
		})
		if !ok {
			return "", "", nil, errors.New("当前 Antigravity 适配器不支持发起审核")
		}
		id, check, err := source.ReviewCaller(token, ticket.RootPID, clientPID)
		if err != nil {
			return "", "", nil, err
		}
		return "antigravity:" + id, termDir, check, nil
	case provider.Codex:
		p, err := a.providers.Lookup(provider.Codex)
		if err != nil {
			return "", "", nil, err
		}
		callerSource, ok := p.(codexReviewRequestCallerSource)
		if !ok {
			return "", "", nil, errors.New("当前 Codex 适配器不支持发起审核")
		}
		id, liveDir, sharedPID, liveCheck, err := callerSource.ReviewRequestCaller(token)
		if err != nil {
			return "", "", nil, err
		}
		rootPID := sharedPID
		if rootPID <= 0 {
			rootPID = ticket.RootPID
		}
		if err := reviewtool.VerifyClientProcess(rootPID, clientPID, executable); err != nil {
			return "", "", nil, err
		}
		key, err := provider.EncodeKey(provider.SessionRef{Provider: provider.Codex, ID: id})
		if err != nil {
			return "", "", nil, errors.New("原会话身份无效，未发起审核")
		}
		check := func() error {
			if !a.terms.IsRunning(token) {
				return errors.New("源终端已关闭")
			}
			return liveCheck()
		}
		return key, liveDir, check, nil
	case provider.Claude:
		if err := reviewtool.VerifyClientProcess(ticket.RootPID, clientPID, executable); err != nil {
			return "", "", nil, err
		}
		id, ok := a.terms.BoundIdentity(token)
		if !ok || strings.HasPrefix(id, "new-") || !validClaudeReviewToken(id) {
			return "", "", nil, errors.New("原会话身份尚未确认，请等待原生会话保存后再审核")
		}
		check := func() error {
			cur, ok := a.terms.BoundIdentity(token)
			if !ok || cur != id {
				return errors.New("当前会话已关闭或切换，未发起审核")
			}
			return nil
		}
		return id, termDir, check, nil
	default:
		return "", "", nil, errors.New("该 Agent 暂不支持发起审核")
	}
}

func (a *App) resolveReviewParentName(parentID, dir string) string {
	if a.store != nil {
		if st, err := a.store.Load(); err == nil {
			if alias := strings.TrimSpace(st.Aliases[parentID]); alias != "" {
				return alias
			}
		}
	}
	if ref, err := provider.DecodeKey(parentID); err == nil {
		if ref.Provider == provider.Claude && a.sessionCatalog != nil {
			if list, _ := a.sessionCatalog.SnapshotWithWarnings(); len(list) > 0 {
				for _, s := range list {
					if s != nil && s.ID == ref.ID && strings.TrimSpace(s.Name) != "" {
						return strings.TrimSpace(s.Name)
					}
				}
			}
		}
	}
	if base := filepath.Base(filepath.Clean(dir)); base != "" && base != "." && base != string(filepath.Separator) {
		return base
	}
	return "原会话"
}

func (a *App) submitReviewDraft(ctx context.Context, token string, kind provider.ID, liveDir, parentID string, req reviewtool.DraftRequest, check func() error) reviewtool.Result {
	if err := ctx.Err(); err != nil {
		return reviewtool.Result{Status: "rejected", Message: "请求已取消"}
	}
	if check != nil {
		if err := check(); err != nil {
			return reviewtool.Result{Status: "rejected", Message: err.Error()}
		}
	}
	ref, err := provider.DecodeKey(parentID)
	if err != nil || strings.HasPrefix(parentID, "new-") || ref.Provider != kind {
		return reviewtool.Result{Status: "rejected", Message: "原会话身份尚未确认，请等待原生会话保存后再审核"}
	}
	if a.isReviewChildSession(parentID) || (token != "" && a.isReviewChildSession(token)) {
		return reviewtool.Result{Status: "rejected", Message: "仅支持在原会话中发起审核"}
	}
	if err := a.reviewDeletionError(parentID); err != nil {
		return reviewtool.Result{Status: "rejected", Message: err.Error()}
	}
	dir := strings.TrimSpace(liveDir)
	if dir == "" && kind != provider.Codex && a.terms != nil {
		if actualDir, ok := a.terms.Dir(token); ok && strings.TrimSpace(actualDir) != "" {
			dir = strings.TrimSpace(actualDir)
		}
	}
	absDir, err := filepath.Abs(dir)
	if err != nil || dir == "" {
		return reviewtool.Result{Status: "rejected", Message: "原会话没有可用的工作目录"}
	}
	if st, err := os.Stat(absDir); err != nil || !st.IsDir() {
		return reviewtool.Result{Status: "rejected", Message: "审核工作目录不可用"}
	}
	parentName := a.resolveReviewParentName(parentID, absDir)
	event := ReviewDraftEvent{
		ParentID:     parentID,
		RuntimeToken: token,
		ParentName:   parentName,
		Dir:          absDir,
		Provider:     string(kind),
		Requirement:  req.Requirement,
		Handoff:      req.Handoff,
		Mode:         req.Mode,
	}
	if !a.publishProviderEvent(a.runtimeContext(), "review:draft", event) {
		return reviewtool.Result{Status: "rejected", Message: "TheOne 界面当前不可用，无法送达审核草稿"}
	}
	return reviewtool.Result{
		Status:     "delivered",
		TargetName: parentName,
		Message:    "已将审核草稿送达 TheOne 界面（目标目录：" + absDir + "），请等待用户在确认面板核对后点击发起。",
	}
}
