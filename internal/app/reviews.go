package app

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/session"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

type ReviewRequest struct {
	ParentID    string `json:"parentId"`
	ParentName  string `json:"parentName"`
	Dir         string `json:"dir"`
	Provider    string `json:"provider"`
	Model       string `json:"model"`
	Effort      string `json:"effort"`
	Requirement string `json:"requirement"`
	Handoff     string `json:"handoff"`
}

func (a *App) LoadReviewState() (state.ReviewState, error) {
	a.reconcileReviewDeletions()
	return a.store.Reviews()
}
func (a *App) SaveReviewRule(rule state.ReviewRule) (state.ReviewRule, error) {
	if rule.ID == "" {
		rule.ID = uuid.NewString()
	}
	rule.Name = strings.TrimSpace(rule.Name)
	err := a.store.PutReviewRule(rule)
	return rule, err
}
func (a *App) DeleteReviewRule(id string) error { return a.store.DeleteReviewRule(id) }

func (a *App) noteAntigravityReviewIdentity(token, id string) {
	if strings.HasPrefix(token, "new-antigravity-review-") {
		if err := a.store.BindReviewRuntime(token, "antigravity:"+id); err != nil {
			a.log("保存审核关联失败: " + err.Error())
		}
	}
}

func (a *App) StartReviewSession(req ReviewRequest) (state.ReviewSession, error) {
	var empty state.ReviewSession
	parentRef, err := provider.DecodeKey(req.ParentID)
	if err != nil || strings.HasPrefix(req.ParentID, "new-") {
		return empty, errors.New("原会话身份尚未确认，请等待原生会话保存后再审核")
	}
	if len(req.ParentName) > 512 || strings.ContainsRune(req.ParentName, 0) {
		return empty, errors.New("原会话名称过长或无效")
	}
	if strings.TrimSpace(req.Dir) == "" {
		return empty, errors.New("原会话没有可用的工作目录")
	}
	dir, err := filepath.Abs(req.Dir)
	if err != nil {
		return empty, err
	}
	info, err := os.Stat(dir)
	if err != nil {
		return empty, err
	}
	if !info.IsDir() {
		return empty, errors.New("审核工作目录不是文件夹")
	}
	id := provider.ID(req.Provider)
	if _, err = a.providers.Lookup(id); err != nil {
		return empty, err
	}
	doc, err := a.store.Reviews()
	if err != nil {
		return empty, err
	}
	for _, rec := range doc.Sessions {
		if rec.ChildID == req.ParentID || rec.RuntimeToken == req.ParentID {
			return empty, errors.New("第一版仅支持对原会话发起审核")
		}
	}
	uid := uuid.NewString()
	token := "new-" + req.Provider + "-review-" + uid
	child := ""
	if id == provider.Claude {
		token = uid
		child = uid
	}
	if len(req.Handoff) > 8<<10 || strings.ContainsRune(req.Handoff, 0) {
		return empty, errors.New("交付说明最多8 KiB，请精简后重试")
	}
	rec := state.ReviewSession{ID: uid, ParentID: req.ParentID, ParentName: req.ParentName, RuntimeToken: token, ChildID: child, Dir: dir, Provider: req.Provider, Model: strings.TrimSpace(req.Model), Effort: req.Effort, Requirement: req.Requirement, Handoff: req.Handoff, CreatedAt: time.Now().UTC().Format(time.RFC3339Nano)}
	prompt := fmt.Sprintf("请开始一次独立审核。\n原会话：%s\n原会话 ID：%s\n工作目录：%s\n这里只提供原会话标识和工作目录，未附带原会话对话全文；若要求依赖缺失的信息，请向用户说明。\n\n用户的审核要求：\n%s", req.ParentName, req.ParentID, dir, req.Requirement)
	if strings.TrimSpace(req.Handoff) != "" {
		prompt += "\n\n本次交付说明（用户已确认的摘录，不是原会话全文）：\n" + req.Handoff
	}
	reportPath, err := reviewfs.Path(rec.Dir, rec.ID, "report.md")
	if err != nil {
		return empty, err
	}
	if err = reviewfs.Ensure(rec.Dir, rec.ID, true); err != nil {
		return empty, err
	}
	rec.ReportPath = reportPath
	prompt += "\n\n请独立核对实际成果，不必读取原会话的完整历史。\n完成后在对话里给出结论，并将完整审核报告保存为 UTF-8 Markdown 文件：\n" + reportPath + "\n报告应包含审核范围、发现及依据、建议、验证和未验证事项。该文件只用于本次审核报告，不代表用户已授权回传或执行修复。若写入权限不足，请明确说明，不要声称已保存。"
	prompt += reviewPublicationInstruction(rec, reportPath)
	if _, err = provider.ReviewArguments(id, nil, rec.Model, rec.Effort, prompt, child); err != nil {
		return empty, err
	}
	a.review.markLaunching(rec.ID, true)
	defer a.review.markLaunching(rec.ID, false)
	if err = a.store.PutReviewSession(rec); err != nil {
		return empty, err
	}
	if err = a.startAgentPTYWithReview(token, id, nil, dir, &reviewLaunchOptions{record: rec, prompt: prompt}); err != nil {
		if rollbackErr := a.store.DeleteReviewSession(uid); rollbackErr != nil {
			a.log("清理失败的审核记录: " + rollbackErr.Error())
		}
		return empty, err
	}
	if err = a.store.PutReviewDefault(string(parentRef.Provider), state.ReviewDefault{
		Provider: rec.Provider, Model: rec.Model, Effort: rec.Effort,
	}); err != nil {
		a.log("保存审核默认配置失败: " + err.Error())
	}
	a.review.signalWatch()
	return rec, nil
}

type reviewLaunchOptions struct {
	record state.ReviewSession
	prompt string
}

// Launch the native CLI as ConPTY's hosted console process. A GUI-subsystem
// intermediary would detach its child from the embedded console.
func (a *App) prepareReviewCommand(id provider.ID, spec *provider.LaunchSpec, review *reviewLaunchOptions) (string, error) {
	exe := spec.Executable
	var err error
	if exe == "" {
		exe, err = a.lookPath(spec.Command)
		if err != nil {
			return "", err
		}
	}
	prefix := []string{}
	ext := strings.ToLower(filepath.Ext(exe))
	if ext == ".cmd" || ext == ".bat" || ext == ".ps1" {
		entry := filepath.Join(filepath.Dir(exe), "node_modules", "@anthropic-ai", "claude-code", "cli.js")
		if id != provider.Claude {
			return "", errors.New("审核需要原生 CLI 可执行文件，无法安全执行此脚本启动器")
		}
		if _, err = os.Stat(entry); err != nil {
			return "", errors.New("未找到 Claude Node CLI 入口，请安装原生 Claude CLI")
		}
		exe, err = a.lookPath("node.exe")
		if err != nil {
			return "", err
		}
		prefix = append(prefix, entry)
	}
	args, err := provider.ReviewArguments(id, spec.Args, review.record.Model, review.record.Effort, review.prompt, review.record.ChildID)
	if err != nil {
		return "", err
	}
	launch := provider.ReviewLaunch{Executable: exe, Args: append(prefix, args...)}
	return provider.ReviewCommandLine(launch)
}

func validClaudeReviewToken(token string) bool {
	return !strings.Contains(token, ":") && !strings.HasPrefix(token, "new-") && session.ValidateID(token) == nil
}

func (a *App) ListReviewModels(agent string) ([]provider.ReviewModel, error) {
	p, err := a.providers.Lookup(provider.ID(agent))
	if err != nil {
		return nil, err
	}
	source, ok := p.(provider.ReviewModelSource)
	if !ok {
		return nil, errors.New("该 Agent 未提供模型列表")
	}
	ctx, cancel := context.WithTimeout(a.runtimeContext(), 15*time.Second)
	defer cancel()
	return source.ListReviewModels(ctx)
}

type ReviewContinuationRequest struct {
	ReviewID    string `json:"reviewId"`
	ParentID    string `json:"parentId"`
	Requirement string `json:"requirement"`
	Handoff     string `json:"handoff"`
}

type ReviewContinuation struct {
	TargetID string          `json:"targetId"`
	Provider string          `json:"provider"`
	Dir      string          `json:"dir"`
	File     InstructionFile `json:"file"`
	Body     string          `json:"body"`
}

func (a *App) reviewContinuationRecord(id string) (state.ReviewSession, error) {
	doc, err := a.store.Reviews()
	if err != nil {
		return state.ReviewSession{}, err
	}
	rec, err := findReviewSession(doc, id)
	if err != nil {
		return rec, err
	}
	ref, err := provider.DecodeKey(rec.ChildID)
	if err != nil || rec.ChildID == rec.ParentID || string(ref.Provider) != rec.Provider {
		return rec, errors.New("审核会话身份尚未确认，暂不可复用")
	}
	switch ref.Provider {
	case provider.Claude, provider.Codex, provider.Antigravity:
	default:
		return rec, errors.New("该 Agent 暂不支持继续审核")
	}
	return rec, reviewDeletionErrorForDoc(doc, rec.ChildID)
}

func (a *App) SaveReviewContinuationFile(req ReviewContinuationRequest) (ReviewContinuation, error) {
	rec, err := a.reviewContinuationRecord(req.ReviewID)
	if err != nil {
		return ReviewContinuation{}, err
	}
	if req.ParentID != rec.ParentID {
		return ReviewContinuation{}, errors.New("该审核会话未关联当前原会话")
	}
	if strings.TrimSpace(req.Requirement) == "" || len(req.Requirement) > 16<<10 || !utf8.ValidString(req.Requirement) || strings.ContainsRune(req.Requirement, 0) {
		return ReviewContinuation{}, errors.New("本轮审核要求为空、过长或格式无效（最多 16 KiB）")
	}
	if len(req.Handoff) > 8<<10 || !utf8.ValidString(req.Handoff) || strings.ContainsRune(req.Handoff, 0) {
		return ReviewContinuation{}, errors.New("交付说明过长或格式无效（最多 8 KiB）")
	}
	reportPath, err := a.reviewReportPath(rec)
	if err != nil {
		return ReviewContinuation{}, err
	}
	body := fmt.Sprintf("# 继续已有审核\n\n请结合本会话的历史审核记录复核本轮成果。\n原会话：%s\n原会话 ID：%s\n工作目录：%s\n\n## 本轮审核要求\n\n%s\n",
		rec.ParentName, rec.ParentID, rec.Dir, req.Requirement)
	if strings.TrimSpace(req.Handoff) != "" {
		body += "\n## 本轮交付说明与文件\n\n" + req.Handoff + "\n"
	}
	body += "\n## 审核报告\n\n完成后给出本轮结论，并将完整的 UTF-8 Markdown 报告保存到已有的报告位置：\n" + reportPath + "\n"
	body += reviewPublicationInstruction(rec, reportPath) + "\n"
	hash := state.ReviewTextHash(body)
	path, err := reviewfs.Write(rec.Dir, rec.ID, "continue-"+shortMaterialHash(hash)+".md", body)
	if err != nil {
		return ReviewContinuation{}, err
	}
	a.review.signalWatch()
	return ReviewContinuation{
		TargetID: rec.ChildID, Provider: rec.Provider, Dir: rec.Dir,
		File: InstructionFile{Path: path, Hash: hash, Size: int64(len(body))}, Body: body,
	}, nil
}

func (a *App) checkReviewContinuationFile(reviewID, target, dir string, file InstructionFile) error {
	rec, err := a.reviewContinuationRecord(reviewID)
	if err != nil {
		return err
	}
	if rec.ChildID != target || !strings.EqualFold(filepath.Clean(rec.Dir), filepath.Clean(dir)) {
		return errors.New("复审目标或工作目录已变化，请重新确认")
	}
	shortPath, err := reviewfs.Path(rec.Dir, rec.ID, "continue-"+shortMaterialHash(file.Hash)+".md")
	if err != nil {
		return err
	}
	fullPath, err := reviewfs.Path(rec.Dir, rec.ID, "continue-"+file.Hash+".md")
	if err != nil {
		return err
	}
	cleaned := filepath.Clean(file.Path)
	if !strings.EqualFold(shortPath, cleaned) && !strings.EqualFold(fullPath, cleaned) {
		return errors.New("复审材料与所选审核会话不匹配")
	}
	return nil
}
