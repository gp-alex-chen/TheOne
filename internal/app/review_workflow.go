package app

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type ReviewFeedbackView struct {
	Review         state.ReviewSession `json:"review"`
	Report         *state.ReviewReport `json:"report"`
	ReportPath     string              `json:"reportPath"`
	CapabilityNote string              `json:"capabilityNote"`
	CanSendFile    bool                `json:"canSendFile"`
	FileTasks      []state.FileTask    `json:"fileTasks"`
}

type ReviewFeedbackRequest struct {
	ReviewID    string `json:"reviewId"`
	ReportID    string `json:"reportId"`
	Body        string `json:"body"`
	Instruction string `json:"instruction"`
}

func findReviewSession(doc state.ReviewState, id string) (state.ReviewSession, error) {
	for _, rec := range doc.Sessions {
		if rec.ID == id {
			return rec, nil
		}
	}
	return state.ReviewSession{}, errors.New("审核会话不存在")
}

func (a *App) reviewRecord(id string) (state.ReviewSession, error) {
	doc, err := a.store.Reviews()
	if err != nil {
		return state.ReviewSession{}, err
	}
	return findReviewSession(doc, id)
}

func boundedReviewExcerpt(text provider.ReviewText) provider.ReviewText {
	if len(text.Text) > 8<<10 {
		body := text.Text[:8<<10]
		for !utf8.ValidString(body) {
			body = body[:len(body)-1]
		}
		text.Text, text.Truncated = body, true
	}
	return text
}

func (a *App) GetReviewHandoff(key, dir string) (provider.ReviewText, error) {
	ref, err := provider.DecodeKey(key)
	if err != nil {
		return provider.ReviewText{}, err
	}
	p, err := a.providers.Lookup(ref.Provider)
	if err != nil {
		return provider.ReviewText{}, err
	}
	reader, ok := p.(provider.ReviewTextSource)
	if !ok {
		return provider.ReviewText{}, errors.New("此 Agent 暂无可靠的最近回复读取接口；可添加交付文件，审核者无需读取原会话全文")
	}
	text, err := reader.ReadReviewText(a.runtimeContext(), ref.ID, dir)
	return boundedReviewExcerpt(text), err
}

func (a *App) ChooseReviewArtifact() (provider.ReviewText, error) {
	path, err := a.fileTasks.choose(a.runtimeContext(), runtime.OpenDialogOptions{Title: "选择交付文件"})
	if err != nil || path == "" {
		return provider.ReviewText{}, err
	}
	f, err := os.Open(path)
	if err != nil {
		return provider.ReviewText{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return provider.ReviewText{}, errors.New("请选择普通交付文件")
	}
	if info.Size() > 64<<20 {
		return provider.ReviewText{}, errors.New("单个交付文件最多64 MiB")
	}
	text := fmt.Sprintf("交付文件：%s\n请直接读取该文件。", path)
	return provider.ReviewText{Text: text, Source: "用户选择的交付文件"}, nil
}

func (a *App) GetReviewFeedbackView(id string) (ReviewFeedbackView, error) {
	doc, err := a.store.Reviews()
	if err != nil {
		return ReviewFeedbackView{}, err
	}
	rec, err := findReviewSession(doc, id)
	if err != nil {
		return ReviewFeedbackView{}, err
	}
	view := ReviewFeedbackView{Review: rec, FileTasks: []state.FileTask{}}
	view.ReportPath, err = a.reviewReportPath(rec)
	if err != nil {
		return ReviewFeedbackView{}, err
	}
	if ref, err := provider.DecodeKey(rec.ParentID); err == nil {
		if p, err := a.providers.Lookup(ref.Provider); err == nil {
			mode := p.Descriptor().FileSendMode
			view.CanSendFile = mode != "" && mode != "manual"
		}
	}
	if view.CanSendFile {
		view.CapabilityNote = "回传会先保存工作目录中的反馈文件，再确认发送给已打开的原会话；已接收不代表处理完成。"
	} else {
		view.CapabilityNote = "此 Agent 暂不支持带回执的自动投递。确认后将保存反馈文件并复制指令，请在原会话中粘贴发送。"
	}
	for _, report := range doc.Reports {
		if report.ReviewID == id && (rec.ReportID == "" || report.ID == rec.ReportID) {
			copy := report
			view.Report = &copy
		}
	}
	if view.CanSendFile {
		files, readErr := a.ListFileInstructions(rec.ParentID)
		if readErr != nil {
			return ReviewFeedbackView{}, readErr
		}
		for _, item := range files {
			if matchesReviewFeedbackFile(rec, view.ReportPath, item.Path) {
				view.FileTasks = append(view.FileTasks, item)
			}
		}
	}
	return view, nil
}

func (a *App) CaptureReviewReport(id string) (state.ReviewReport, error) {
	rec, err := a.reviewRecord(id)
	if err != nil {
		return state.ReviewReport{}, err
	}
	path, err := a.reviewReportPath(rec)
	if err != nil {
		return state.ReviewReport{}, err
	}
	text := provider.ReviewText{Source: "审核报告文件"}
	reportDir, openDirErr := a.openReviewReportDirectory(rec, false)
	if openDirErr != nil && !os.IsNotExist(openDirErr) {
		return state.ReviewReport{}, openDirErr
	}
	if reportDir != nil {
		defer reportDir.Close()
		file, openErr := reportDir.OpenFile("report.md", false)
		if openErr == nil {
			text.Text, err = reviewfs.ReadReportText(file, reportDir)
			if err != nil {
				return state.ReviewReport{}, err
			}
			text.SourceID = state.ReviewTextHash(text.Text)
		} else if !os.IsNotExist(openErr) {
			return state.ReviewReport{}, openErr
		}
	}
	if text.Text == "" {
		if rec.ChildID == "" {
			return state.ReviewReport{}, errors.New("审核尚未保存报告或确认原生身份，请完成审核后再读取")
		}
		text, err = a.GetReviewHandoff(rec.ChildID, rec.Dir)
		if err != nil {
			return state.ReviewReport{}, fmt.Errorf("尚未找到报告；可在审核会话要求保存到 %s：%w", path, err)
		}
		if text.Truncated {
			return state.ReviewReport{}, errors.New("最近回复较长，未保存截断报告；请让审核会话将完整报告写入指定文件")
		}
		if _, err = reviewfs.Write(rec.Dir, rec.ID, "report.md", text.Text); err != nil {
			return state.ReviewReport{}, err
		}
	}
	report, err := a.store.PutReviewReport(state.ReviewReport{ID: uuid.NewString(), ReviewID: rec.ID, Body: text.Text, Source: text.Source, SourceID: text.SourceID, CreatedAt: time.Now().UTC().Format(time.RFC3339Nano)})
	if err == nil {
		a.review.noteManualReport(report.ID)
		a.signalReviewDelivery(rec.ID)
	}
	return report, err
}

// Preparing a feedback file never queues or sends it.
func (a *App) SaveReviewFeedbackFile(req ReviewFeedbackRequest) (InstructionFile, error) {
	return a.saveReviewFeedbackFile(req, false)
}

func (a *App) saveReviewFeedbackFile(req ReviewFeedbackRequest, fromReviewer bool) (InstructionFile, error) {
	doc, err := a.store.Reviews()
	if err != nil {
		return InstructionFile{}, err
	}
	rec, err := findReviewSession(doc, req.ReviewID)
	if err != nil {
		return InstructionFile{}, err
	}
	if len(req.Body) > 64<<10 || !utf8.ValidString(req.Body) || strings.ContainsRune(req.Body, 0) || len(req.Instruction) > 4<<10 || !utf8.ValidString(req.Instruction) || strings.ContainsRune(req.Instruction, 0) {
		return InstructionFile{}, errors.New("反馈内容或处理要求无效")
	}
	var selected *state.ReviewReport
	for _, report := range doc.Reports {
		if report.ID == req.ReportID && report.ReviewID == rec.ID {
			copy := report
			selected = &copy
		}
	}
	if selected == nil {
		return InstructionFile{}, errors.New("报告版本不存在，请重新读取报告")
	}
	for _, deletion := range doc.Deletions {
		if deletion.ReviewID == rec.ID {
			return InstructionFile{}, errors.New("审核正在删除，未生成反馈文件")
		}
	}
	reportFile, err := a.confirmedReviewReportFile(rec, *selected)
	if err != nil {
		return InstructionFile{}, err
	}
	if strings.TrimSpace(req.Body) == "" && strings.TrimSpace(req.Instruction) == "" {
		return reportFile, nil
	}
	body := fmt.Sprintf("# 审核反馈\n\n审核 ID：%s\n报告版本：%s\n目标原会话：%s\n\n## 原始审核报告\n\n请读取报告文件：%s\n\n", rec.ID, req.ReportID, rec.ParentID, reportFile.Path)
	comments, instructions := "用户补充意见", "用户的处理要求"
	if fromReviewer {
		comments, instructions = "审核会话补充意见", "审核会话转述的处理要求"
	}
	if strings.TrimSpace(req.Body) != "" {
		body += "## " + comments + "\n\n" + req.Body + "\n\n"
	}
	if strings.TrimSpace(req.Instruction) != "" {
		body += "## " + instructions + "\n\n" + req.Instruction + "\n"
	}
	id := state.ReviewTextHash(body)
	path, err := reviewfs.Write(rec.Dir, rec.ID, "feedback-"+shortMaterialHash(id)+".md", body)
	if err != nil {
		return InstructionFile{}, err
	}
	return InstructionFile{Path: path, Hash: id, Size: int64(len(body))}, nil
}

func (a *App) signalReviewDelivery(id string) {
	a.acceptProviderEvent(provider.Event{Kind: provider.EventDeliveryChanged, DeliveryKind: "review_feedback", ReviewID: id})
}

type reviewDeliveryStamp struct {
	kind, id, reportID string
}

func (a *App) reviewDeliveryObserver(dispatcher *eventDispatcher) func(state.ReviewState) {
	observe := deliverySnapshotObserver[reviewDeliveryStamp](func(id string) {
		a.acceptEventOn(dispatcher, provider.Event{Kind: provider.EventDeliveryChanged, DeliveryKind: "review_feedback", ReviewID: id})
	})
	return func(doc state.ReviewState) {
		views := map[string][]reviewDeliveryStamp{}
		for _, rec := range doc.Sessions {
			views[rec.ID] = append(views[rec.ID], reviewDeliveryStamp{kind: "session", id: rec.ID, reportID: rec.ReportID})
		}
		for _, report := range doc.Reports {
			views[report.ReviewID] = append(views[report.ReviewID], reviewDeliveryStamp{kind: "report", id: report.ID, reportID: report.Hash})
		}
		observe(views)
	}
}

func (a *App) runReviewWatches(ctx context.Context) {
	dispatcher := a.currentEvents()
	observe := a.reviewDeliveryObserver(dispatcher)
	publications := newReviewReportWatches(a, ctx, dispatcher)
	defer publications.close()
	runReviewFeedbackLoop(ctx, a.review.feedbackWake, func() <-chan struct{} {
		changes, err := a.store.WatchReviewChanges(ctx)
		if err != nil && ctx.Err() == nil {
			a.log("监听审核状态变化失败，暂时定时检查: " + err.Error())
		}
		return changes
	}, func() bool {
		if !a.lifecycle.runningContext(ctx) {
			return false
		}
		doc, err := a.store.ReviewDispatchSnapshot()
		if err != nil {
			return true
		}
		publications.observe(doc)
		observe(doc)
		return false
	}, func() (<-chan time.Time, func()) {
		timer := time.NewTimer(time.Second)
		return timer.C, func() { timer.Stop() }
	})
}

// The retry clock is only armed when a scan failed or the OS watcher is unavailable.
func runReviewFeedbackLoop(ctx context.Context, wake <-chan struct{}, watch func() <-chan struct{}, scan func() bool, retry func() (<-chan time.Time, func())) {
	waitForRetry := func() {
		tick, stop := retry()
		defer stop()
		select {
		case <-ctx.Done():
		case <-wake:
		case <-tick:
		}
	}
	var changes <-chan struct{}
	for ctx.Err() == nil {
		if changes == nil {
			changes = watch()
		}
		active := scan()
		if ctx.Err() != nil {
			return
		}
		if active || changes == nil {
			waitForRetry()
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-wake:
		case _, ok := <-changes:
			if !ok {
				changes = nil
				waitForRetry()
			}
		}
	}
}
