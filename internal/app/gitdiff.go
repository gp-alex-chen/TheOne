package app

import (
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/gp-alex-chen/claude-session-manager/internal/gitdiff"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
)

const maxRetainedDiffNotes = 5

type SaveGitDiffNoteRequest struct {
	Dir  string `json:"dir"`
	Body string `json:"body"`
}

func (a *App) gitDiffService() *gitdiff.Service {
	svc := gitdiff.NewService()
	if a.lookPath != nil {
		svc.LookPath = a.lookPath
	}
	return svc
}

func (a *App) GetGitStatus(dir string) (gitdiff.StatusResult, error) {
	normalized, err := normalizeAppProjectDir(dir)
	if err != nil {
		return gitdiff.StatusResult{}, err
	}
	return a.gitDiffService().GetStatus(a.runtimeContext(), normalized)
}

func (a *App) GetGitFileDiff(dir, path string, options gitdiff.DiffOptions) (gitdiff.FileDiffResult, error) {
	normalized, err := normalizeAppProjectDir(dir)
	if err != nil {
		return gitdiff.FileDiffResult{}, err
	}
	return a.gitDiffService().GetFileDiff(a.runtimeContext(), normalized, path, options)
}

func (a *App) SaveGitDiffNote(request SaveGitDiffNoteRequest) (InstructionFile, error) {
	normalized, err := normalizeAppProjectDir(request.Dir)
	if err != nil {
		return InstructionFile{}, err
	}
	info, err := os.Stat(normalized)
	if err != nil || !info.IsDir() {
		return InstructionFile{}, fmt.Errorf("项目目录不可用: %s", normalized)
	}
	body := strings.ReplaceAll(request.Body, "\r\n", "\n")
	if strings.TrimSpace(body) == "" {
		return InstructionFile{}, fmt.Errorf("Diff 标注内容不能为空")
	}
	if !strings.HasSuffix(body, "\n") {
		body += "\n"
	}
	shortID := strings.ToLower(strings.ReplaceAll(uuid.NewString(), "-", ""))[:8]
	name := fmt.Sprintf("note-%s-%s.md", time.Now().Format("20060102-150405"), shortID)
	targetPath, err := reviewfs.DiffNotePath(normalized, name)
	if err != nil {
		return InstructionFile{}, err
	}
	if err := reviewfs.EnsureDiffNotesDir(normalized); err != nil {
		return InstructionFile{}, err
	}
	ignored, isRepo, err := a.gitDiffService().CheckPathIgnored(a.runtimeContext(), normalized, targetPath)
	if err != nil {
		return InstructionFile{}, err
	}
	if isRepo && !ignored {
		return InstructionFile{}, fmt.Errorf(".theone/diff-notes/.gitignore 未有效忽略标注文件（可能缺少 \"*\" 或含例外规则），为避免标注进入 Git 状态已取消保存；请补加 \"*\" 或移除该文件后重试")
	}
	written, err := reviewfs.WriteDiffNote(normalized, name, body, maxRetainedDiffNotes)
	if err != nil {
		return InstructionFile{}, err
	}
	return InstructionFile{
		Path: written.Path,
		Hash: written.Hash,
		Size: written.Size,
	}, nil
}
