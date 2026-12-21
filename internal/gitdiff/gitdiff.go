package gitdiff

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

const (
	MaxFileListEntries   = 500
	MaxFullFileBytes     = 512 << 10 // 512 KiB per side for full-file expansion
	MaxDiffOutputBytes   = 4 << 20   // 4 MiB hard cap on git stdout
	MaxStderrBytes       = 64 << 10
	MaxLineCount         = 15000
	MaxFallbackDiffLines = 6000 // cap rendered rows in hunk-only fallback mode

	defaultStatusTimeout = 8 * time.Second
	defaultDiffTimeout   = 12 * time.Second
)

// FileChange represents one working-tree or staged change relative to HEAD.
type FileChange struct {
	Path      string `json:"path"`
	OldPath   string `json:"oldPath,omitempty"`
	Status    string `json:"status"` // modified | added | deleted | renamed | untracked | conflicted
	Staged    bool   `json:"staged"`
	Unstaged  bool   `json:"unstaged"`
	Untracked bool   `json:"untracked"`
	Recreated bool   `json:"recreated,omitempty"` // staged deletion recreated in worktree
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	Binary    bool   `json:"binary,omitempty"`
}

// StatusResult summarizes git repository changes for a workspace directory.
type StatusResult struct {
	IsRepo      bool         `json:"isRepo"`
	GitMissing  bool         `json:"gitMissing,omitempty"`
	RepoRoot    string       `json:"repoRoot"`
	Branch      string       `json:"branch"`
	HeadShort   string       `json:"headShort"`
	HeadMissing bool         `json:"headMissing,omitempty"`
	Detached    bool         `json:"detached,omitempty"`
	Changes     []FileChange `json:"changes"`
	Truncated   bool         `json:"truncated,omitempty"`
	TotalCount  int          `json:"totalCount"`
}

// DiffOptions configures a single-file diff query.
type DiffOptions struct {
	IgnoreWhitespace string `json:"ignoreWhitespace,omitempty"` // "" | "none" | "eol" | "all"
	OldPath          string `json:"oldPath,omitempty"`
	Untracked        bool   `json:"untracked,omitempty"`
	Recreated        bool   `json:"recreated,omitempty"`
}

// HunkLine represents one unified diff line (populated when FullFile is false).
type HunkLine struct {
	Kind    string `json:"kind"` // context | delete | add
	OldLine int    `json:"oldLine,omitempty"`
	NewLine int    `json:"newLine,omitempty"`
	Text    string `json:"text"`
}

// Hunk describes a contiguous changed block between base and current versions.
type Hunk struct {
	OldStart int        `json:"oldStart"`
	OldCount int        `json:"oldCount"`
	NewStart int        `json:"newStart"`
	NewCount int        `json:"newCount"`
	Header   string     `json:"header,omitempty"`
	Lines    []HunkLine `json:"lines,omitempty"`
}

// FileDiffResult contains structured diff data for rendering side-by-side or unified views.
type FileDiffResult struct {
	RepoRoot     string   `json:"repoRoot"`
	Path         string   `json:"path"`
	OldPath      string   `json:"oldPath,omitempty"`
	Status       string   `json:"status"`
	BaseLabel    string   `json:"baseLabel"`
	CurrentLabel string   `json:"currentLabel"`
	FullFile     bool     `json:"fullFile"`
	OldLines     []string `json:"oldLines,omitempty"`
	NewLines     []string `json:"newLines,omitempty"`
	Hunks        []Hunk   `json:"hunks"`
	Additions    int      `json:"additions"`
	Deletions    int      `json:"deletions"`
	Binary       bool     `json:"binary,omitempty"`
	TooLarge     bool     `json:"tooLarge,omitempty"`
	Notice       string   `json:"notice,omitempty"`
}

// Service runs read-only git queries safely without taking optional locks.
type Service struct {
	LookPath      func(string) (string, error)
	StatusTimeout time.Duration
	DiffTimeout   time.Duration
}

// NewService returns a Service with default timeouts and PATH lookup.
func NewService() *Service {
	return &Service{
		LookPath:      exec.LookPath,
		StatusTimeout: defaultStatusTimeout,
		DiffTimeout:   defaultDiffTimeout,
	}
}

type boundedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	if b.limit <= 0 {
		b.truncated = true
		return len(p), nil
	}
	remain := b.limit - b.buf.Len()
	if remain <= 0 {
		b.truncated = true
		return len(p), nil
	}
	if len(p) > remain {
		_, _ = b.buf.Write(p[:remain])
		b.truncated = true
		return len(p), nil
	}
	_, _ = b.buf.Write(p)
	return len(p), nil
}

type cmdOutput struct {
	stdout          []byte
	stderr          string
	stdoutTruncated bool
	exitCode        int
	err             error
}

func (s *Service) findGit() (string, error) {
	lookup := s.LookPath
	if lookup == nil {
		lookup = exec.LookPath
	}
	return lookup("git")
}

func (s *Service) runGit(ctx context.Context, gitBin, dir string, maxStdout int, args ...string) cmdOutput {
	return s.runGitWithFlags(ctx, gitBin, dir, maxStdout, true, args...)
}

func (s *Service) runGitWithFlags(ctx context.Context, gitBin, dir string, maxStdout int, literalPathspecs bool, args ...string) cmdOutput {
	prefix := []string{"--no-optional-locks"}
	if literalPathspecs {
		prefix = append(prefix, "--literal-pathspecs")
	}
	prefix = append(prefix, "-c", "core.quotepath=false")
	fullArgs := append(prefix, args...)
	cmd := exec.CommandContext(ctx, gitBin, fullArgs...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=never")
	stdout := &boundedBuffer{limit: maxStdout}
	stderr := &boundedBuffer{limit: MaxStderrBytes}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	err := winproc.RunSuspendedInJob(cmd)
	out := cmdOutput{
		stdout:          stdout.buf.Bytes(),
		stderr:          strings.TrimSpace(stderr.buf.String()),
		stdoutTruncated: stdout.truncated,
		err:             err,
	}
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			out.exitCode = exitErr.ExitCode()
		} else {
			out.exitCode = -1
		}
	}
	return out
}

func normalizeDir(dir string) (string, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return "", errors.New("项目目录不能为空")
	}
	abs, err := filepath.Abs(filepath.Clean(dir))
	if err != nil {
		return "", fmt.Errorf("规范化项目目录失败: %w", err)
	}
	info, err := os.Stat(abs)
	if err != nil || !info.IsDir() {
		return "", fmt.Errorf("项目目录不可用: %s", abs)
	}
	return abs, nil
}

// cleanRelPath validates a repository-relative path without stripping valid
// leading or trailing spaces in filenames.
func cleanRelPath(rel string) (string, error) {
	if rel == "" || strings.ContainsAny(rel, "\x00\r\n") {
		return "", errors.New("文件路径无效")
	}
	normalized := strings.ReplaceAll(rel, "\\", "/")
	if strings.HasPrefix(normalized, "/") || strings.HasSuffix(normalized, "/") {
		return "", errors.New("文件路径必须为有效相对路径")
	}
	if len(normalized) >= 2 && normalized[1] == ':' {
		return "", errors.New("文件路径不能包含盘符")
	}
	parts := strings.Split(normalized, "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return "", errors.New("文件路径不能越出仓库根目录")
		}
	}
	return strings.Join(parts, "/"), nil
}

func resolveInsideRepo(repoRoot, relPath string) (string, error) {
	full := filepath.Join(repoRoot, filepath.FromSlash(relPath))
	rel, err := filepath.Rel(repoRoot, full)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return "", errors.New("文件路径越出仓库根目录")
	}
	return full, nil
}

type repoMeta struct {
	repoRoot    string
	branch      string
	headShort   string
	headMissing bool
	detached    bool
}

func (s *Service) inspectRepo(ctx context.Context, gitBin, dir string) (repoMeta, bool, error) {
	top := s.runGit(ctx, gitBin, dir, 64<<10, "rev-parse", "--show-toplevel")
	if top.err != nil {
		if ctx.Err() != nil {
			return repoMeta{}, false, errors.New("检测 Git 仓库超时")
		}
		if top.exitCode == 128 {
			return repoMeta{}, false, nil
		}
		return repoMeta{}, false, fmt.Errorf("检测 Git 仓库失败: %s", firstNonEmpty(top.stderr, top.err.Error()))
	}
	rootRaw := strings.TrimRight(string(top.stdout), "\r\n")
	if rootRaw == "" {
		return repoMeta{}, false, nil
	}
	repoRoot := filepath.Clean(filepath.FromSlash(rootRaw))
	meta := repoMeta{repoRoot: repoRoot}

	headCheck := s.runGit(ctx, gitBin, repoRoot, 1024, "rev-parse", "--verify", "--quiet", "HEAD")
	if headCheck.err != nil {
		if ctx.Err() != nil {
			return repoMeta{}, false, errors.New("检测 Git HEAD 超时")
		}
		if headCheck.exitCode == 1 {
			meta.headMissing = true
		} else {
			return repoMeta{}, false, fmt.Errorf("读取 Git HEAD 失败: %s", firstNonEmpty(headCheck.stderr, headCheck.err.Error()))
		}
	} else {
		shortOut := s.runGit(ctx, gitBin, repoRoot, 1024, "rev-parse", "--short", "HEAD")
		if shortOut.err != nil {
			if ctx.Err() != nil {
				return repoMeta{}, false, errors.New("读取 HEAD 简短哈希超时")
			}
			return repoMeta{}, false, fmt.Errorf("读取 HEAD 简短哈希失败: %s", firstNonEmpty(shortOut.stderr, shortOut.err.Error()))
		}
		meta.headShort = strings.TrimSpace(string(shortOut.stdout))
	}

	sym := s.runGit(ctx, gitBin, repoRoot, 4096, "symbolic-ref", "--short", "HEAD")
	if sym.err == nil {
		meta.branch = strings.TrimSpace(string(sym.stdout))
	} else if !meta.headMissing {
		meta.detached = true
		meta.branch = meta.headShort
	} else {
		meta.branch = "HEAD"
	}
	return meta, true, nil
}

func hasGitMarker(dir string) bool {
	curr := filepath.Clean(dir)
	for {
		if _, err := os.Lstat(filepath.Join(curr, ".git")); err == nil {
			return true
		}
		parent := filepath.Dir(curr)
		if parent == curr {
			return false
		}
		curr = parent
	}
}

func canonicalizePathForRel(path string) string {
	clean := filepath.Clean(path)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		return filepath.Clean(resolved)
	}
	var suffix []string
	curr := clean
	for {
		parent := filepath.Dir(curr)
		if parent == curr {
			return clean
		}
		suffix = append(suffix, filepath.Base(curr))
		curr = parent
		if resolved, err := filepath.EvalSymlinks(curr); err == nil {
			for i := len(suffix) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, suffix[i])
			}
			return filepath.Clean(resolved)
		}
	}
}

func isWithinDir(base, target string) bool {
	rel, err := filepath.Rel(base, target)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}

// CheckPathIgnored checks whether absTargetPath inside dir is ignored by Git.
// Non-Git directories without any ancestor .git marker report (ignored=true, isRepo=false).
// If a .git marker exists but git cannot run or probe fails, an explicit error is returned
// so callers never write unverified files into a Git repository.
func (s *Service) CheckPathIgnored(ctx context.Context, dir, absTargetPath string) (ignored bool, isRepo bool, err error) {
	absDir, err := normalizeDir(dir)
	if err != nil {
		return false, false, err
	}
	gitBin, err := s.findGit()
	if err != nil {
		if hasGitMarker(absDir) {
			return false, true, errors.New("检测到 Git 仓库但未找到 git 可执行文件，无法校验 .theone/diff-notes 忽略规则，已取消保存")
		}
		return true, false, nil
	}
	timeout := s.StatusTimeout
	if timeout <= 0 {
		timeout = defaultStatusTimeout
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	meta, ok, err := s.inspectRepo(runCtx, gitBin, absDir)
	if err != nil {
		return false, hasGitMarker(absDir), err
	}
	if !ok {
		if hasGitMarker(absDir) {
			return false, true, errors.New("检测到 .git 目录但 Git 仓库探测失败，无法校验 .theone/diff-notes 忽略规则，已取消保存")
		}
		return true, false, nil
	}
	canonRoot := canonicalizePathForRel(meta.repoRoot)
	canonTarget := canonicalizePathForRel(absTargetPath)
	rel, err := filepath.Rel(canonRoot, canonTarget)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		if isWithinDir(canonicalizePathForRel(absDir), canonTarget) {
			return false, true, errors.New("无法解析目标文件相对 Git 仓库根目录的路径，已取消保存")
		}
		return true, true, nil
	}
	relSlash := filepath.ToSlash(rel)
	// `git check-ignore` rejects --literal-pathspecs because it always treats
	// arguments as literal paths without pathspec magic.
	out := s.runGitWithFlags(runCtx, gitBin, meta.repoRoot, 4096, false, "check-ignore", "-q", "--", relSlash)
	if out.err == nil {
		return true, true, nil
	}
	if out.exitCode == 1 {
		return false, true, nil
	}
	if runCtx.Err() != nil {
		return false, true, errors.New("校验 Git 忽略规则超时")
	}
	return false, true, fmt.Errorf("校验 Git 忽略规则失败: %s", firstNonEmpty(out.stderr, out.err.Error()))
}

// GetStatus returns repository metadata and all changed/untracked files relative to HEAD.
func (s *Service) GetStatus(ctx context.Context, dir string) (StatusResult, error) {
	absDir, err := normalizeDir(dir)
	if err != nil {
		return StatusResult{}, err
	}
	gitBin, err := s.findGit()
	if err != nil {
		return StatusResult{IsRepo: false, GitMissing: true, Changes: []FileChange{}}, nil
	}
	timeout := s.StatusTimeout
	if timeout <= 0 {
		timeout = defaultStatusTimeout
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	meta, isRepo, err := s.inspectRepo(runCtx, gitBin, absDir)
	if err != nil {
		return StatusResult{}, err
	}
	if !isRepo {
		return StatusResult{IsRepo: false, Changes: []FileChange{}}, nil
	}

	stOut := s.runGit(runCtx, gitBin, meta.repoRoot, MaxDiffOutputBytes, "status", "--porcelain=v1", "-z", "-uall")
	if stOut.err != nil {
		if runCtx.Err() != nil {
			return StatusResult{}, errors.New("读取 Git 状态超时")
		}
		return StatusResult{}, fmt.Errorf("读取 Git 状态失败: %s", firstNonEmpty(stOut.stderr, stOut.err.Error()))
	}

	changes := parsePorcelainZ(stOut.stdout)
	total := len(changes)
	truncated := stOut.stdoutTruncated
	if len(changes) > MaxFileListEntries {
		changes = changes[:MaxFileListEntries]
		truncated = true
	}

	// Best-effort numstat for tracked files in one pass.
	numArgs := []string{"diff", "--numstat", "-z", "-M", "HEAD"}
	if meta.headMissing {
		numArgs = []string{"diff", "--numstat", "-z", "-M", "--cached"}
	}
	var stats map[string]numstatEntry
	numOut := s.runGit(runCtx, gitBin, meta.repoRoot, MaxDiffOutputBytes, numArgs...)
	if numOut.err == nil && len(numOut.stdout) > 0 {
		stats = parseNumstatZ(numOut.stdout)
		for i := range changes {
			if stat, ok := stats[changes[i].Path]; ok {
				changes[i].Additions = stat.additions
				changes[i].Deletions = stat.deletions
				changes[i].Binary = stat.binary
			}
		}
	}

	// Recompute exact two-blob stats for:
	// 1. Staged-deleted then recreated files (git diff HEAD only reflects the deletion);
	// 2. Renamed files whose heavy rewrite prevented git diff -M from pairing them.
	if !meta.headMissing {
		for i := range changes {
			if changes[i].Recreated {
				adds, dels, bin, ok := s.twoBlobFileStat(runCtx, gitBin, meta.repoRoot, changes[i].Path, changes[i].Path)
				if ok {
					changes[i].Additions = adds
					changes[i].Deletions = dels
					changes[i].Binary = bin
				} else {
					changes[i].Additions = 0
					changes[i].Deletions = 0
				}
				continue
			}
			if changes[i].Status == "renamed" && changes[i].OldPath != "" && changes[i].OldPath != changes[i].Path {
				if stat, ok := stats[changes[i].Path]; !ok || stat.oldPath != changes[i].OldPath {
					adds, dels, bin, ok := s.twoBlobFileStat(runCtx, gitBin, meta.repoRoot, changes[i].OldPath, changes[i].Path)
					if ok {
						changes[i].Additions = adds
						changes[i].Deletions = dels
						changes[i].Binary = bin
					} else {
						changes[i].Additions = 0
						changes[i].Deletions = 0
					}
				}
			}
		}
	}

	return StatusResult{
		IsRepo:      true,
		RepoRoot:    meta.repoRoot,
		Branch:      meta.branch,
		HeadShort:   meta.headShort,
		HeadMissing: meta.headMissing,
		Detached:    meta.detached,
		Changes:     changes,
		Truncated:   truncated,
		TotalCount:  total,
	}, nil
}

func (s *Service) twoBlobFileStat(ctx context.Context, gitBin, repoRoot, basePath, workPath string) (adds, dels int, binary, ok bool) {
	headOut := s.runGit(ctx, gitBin, repoRoot, MaxDiffOutputBytes, "show", "HEAD:"+basePath)
	if headOut.err != nil || headOut.stdoutTruncated {
		return 0, 0, false, false
	}
	workExists, workBytes, workTooLarge, workNotice, workErr := readWorkingFile(repoRoot, workPath, MaxDiffOutputBytes)
	if workErr != nil || !workExists || workTooLarge || workNotice != "" {
		return 0, 0, false, false
	}
	if isBinaryContent(headOut.stdout) || isBinaryContent(workBytes) {
		return 0, 0, true, true
	}
	_, adds, dels, isBin, truncated, err := s.runNoIndexDiff(ctx, gitBin, repoRoot, headOut.stdout, workBytes, nil, 0, 0)
	if err != nil || truncated {
		return 0, 0, false, false
	}
	return adds, dels, isBin, true
}

// GetFileDiff returns structured diff data comparing HEAD to the working tree for relPath.
func (s *Service) GetFileDiff(ctx context.Context, dir, relPath string, opts DiffOptions) (FileDiffResult, error) {
	absDir, err := normalizeDir(dir)
	if err != nil {
		return FileDiffResult{}, err
	}
	cleanPath, err := cleanRelPath(relPath)
	if err != nil {
		return FileDiffResult{}, err
	}
	cleanOldPath := ""
	if opts.OldPath != "" {
		cleanOldPath, err = cleanRelPath(opts.OldPath)
		if err != nil {
			return FileDiffResult{}, err
		}
	}
	gitBin, err := s.findGit()
	if err != nil {
		return FileDiffResult{}, errors.New("未找到 git 可执行文件")
	}
	timeout := s.DiffTimeout
	if timeout <= 0 {
		timeout = defaultDiffTimeout
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	meta, isRepo, err := s.inspectRepo(runCtx, gitBin, absDir)
	if err != nil {
		return FileDiffResult{}, err
	}
	if !isRepo {
		return FileDiffResult{}, errors.New("当前目录不是 Git 仓库")
	}

	basePath := cleanPath
	if cleanOldPath != "" {
		basePath = cleanOldPath
	}
	basePrefix := "HEAD"
	if meta.headShort != "" {
		basePrefix = meta.headShort
	}

	result := FileDiffResult{
		RepoRoot:     meta.repoRoot,
		Path:         cleanPath,
		OldPath:      cleanOldPath,
		BaseLabel:    basePrefix + " " + basePath,
		CurrentLabel: "当前版本",
		Hunks:        []Hunk{},
	}

	// Read working tree side with path-component symlink checks and bounded reads.
	workExists, workBytes, workTooLarge, workNotice, err := readWorkingFile(meta.repoRoot, cleanPath, MaxFullFileBytes)
	if err != nil {
		return FileDiffResult{}, err
	}
	if workNotice != "" {
		result.Status = "modified"
		result.Notice = workNotice
		return result, nil
	}

	// Untracked or unborn HEAD file: purely added content.
	if opts.Untracked || meta.headMissing {
		result.Status = "untracked"
		if !opts.Untracked {
			result.Status = "added"
		}
		result.BaseLabel = "新文件"
		if !workExists {
			result.CurrentLabel = "已删除"
			result.Notice = "文件在工作区已不存在"
			return result, nil
		}
		if workTooLarge {
			result.TooLarge = true
			result.Notice = "新增文件超过 512 KiB，已跳过内联预览"
			return result, nil
		}
		if isBinaryContent(workBytes) {
			result.Binary = true
			result.Notice = "二进制文件暂不支持文本对比"
			return result, nil
		}
		return populateSingleSideDiff(result, workBytes, false, true), nil
	}

	// Read base version from HEAD (distinguishing absent path from git read errors).
	headExists, headBytes, headTooLarge, headErr := s.readHeadFile(runCtx, gitBin, meta.repoRoot, basePath)
	if headErr != nil {
		return FileDiffResult{}, headErr
	}

	switch {
	case !headExists && workExists:
		result.Status = "added"
		result.BaseLabel = "新文件"
	case headExists && !workExists:
		result.Status = "deleted"
		result.CurrentLabel = "已删除"
	case cleanOldPath != "" && cleanOldPath != cleanPath:
		result.Status = "renamed"
	default:
		result.Status = "modified"
	}

	if (headExists && isBinaryContent(headBytes)) || (workExists && isBinaryContent(workBytes)) {
		result.Binary = true
		result.Notice = "二进制文件暂不支持文本对比"
		return result, nil
	}

	// Fast path: pure addition (staged new file not in HEAD) or pure deletion.
	if !headExists && workExists {
		return populateSingleSideDiff(result, workBytes, workTooLarge, true), nil
	}
	if headExists && !workExists {
		return populateSingleSideDiff(result, headBytes, headTooLarge, false), nil
	}
	if !headExists && !workExists {
		result.Notice = "文件在 HEAD 与工作区均不存在"
		return result, nil
	}

	// Detect staged deletion recreated in worktree even when opts.Recreated is omitted.
	recreated := opts.Recreated
	if !recreated && basePath == cleanPath {
		recreated = s.isStagedDeleted(runCtx, gitBin, meta.repoRoot, cleanPath)
	}

	// Both sides exist: decide full-file mode vs hunk-only fallback.
	wsFlags := whitespaceFlags(opts.IgnoreWhitespace)
	canFull := !headTooLarge && !workTooLarge
	var oldLines, newLines []string
	if canFull {
		oldLines = splitLines(headBytes)
		newLines = splitLines(workBytes)
		if len(oldLines) > MaxLineCount || len(newLines) > MaxLineCount {
			canFull = false
		}
	}

	if canFull {
		useNoIndex := basePath != cleanPath || recreated
		var (
			hunks      []Hunk
			adds, dels int
			isBin      bool
			diffErr    error
		)
		if useNoIndex {
			hunks, adds, dels, isBin, _, diffErr = s.runNoIndexDiff(runCtx, gitBin, meta.repoRoot, headBytes, workBytes, wsFlags, 0, 0)
		} else {
			hunks, adds, dels, isBin, diffErr = s.runRepoDiff(runCtx, gitBin, meta.repoRoot, cleanPath, wsFlags)
		}
		if diffErr != nil {
			return FileDiffResult{}, diffErr
		}
		if isBin {
			result.Binary = true
			result.Notice = "二进制文件暂不支持文本对比"
			return result, nil
		}
		result.FullFile = true
		result.OldLines = oldLines
		result.NewLines = newLines
		result.Hunks = hunks
		result.Additions = adds
		result.Deletions = dels
		if len(hunks) == 0 {
			if recreated {
				result.Notice = "文件已暂存删除但工作区重建了相同内容，当前无文本差异"
			} else {
				result.Notice = "当前对比选项下没有可见文本差异（可能仅空白或文件模式变化）"
			}
		}
		return result, nil
	}

	// Large file fallback: unified hunks with 3 lines of context and bounded line count.
	// Known renames and staged-delete recreations always compare the exact two blobs
	// so low-similarity rewrites never split into two diff sections or drop one side.
	var (
		hunks        []Hunk
		adds, dels   int
		isBin        bool
		tooManyLines bool
		diffErr      error
	)
	if basePath != cleanPath || recreated {
		hunks, adds, dels, isBin, tooManyLines, diffErr = s.runLargeTwoBlobDiff(runCtx, gitBin, meta.repoRoot, basePath, cleanPath, wsFlags)
	} else {
		hunks, adds, dels, isBin, tooManyLines, diffErr = s.runLargeDiff(runCtx, gitBin, meta.repoRoot, cleanPath, wsFlags)
	}
	if diffErr != nil {
		return FileDiffResult{}, diffErr
	}
	if isBin {
		result.Binary = true
		result.Notice = "二进制文件暂不支持文本对比"
		return result, nil
	}
	if tooManyLines {
		result.TooLarge = true
		result.Notice = fmt.Sprintf("文件差异超过渲染上限（4 MiB 或 %d 行），已跳过内联渲染", MaxFallbackDiffLines)
		return result, nil
	}
	result.FullFile = false
	result.Hunks = hunks
	result.Additions = adds
	result.Deletions = dels
	result.Notice = "文件较大，仅展示改动上下文"
	if len(hunks) == 0 {
		result.Notice = "当前对比选项下没有可见文本差异"
	}
	return result, nil
}

func (s *Service) isStagedDeleted(ctx context.Context, gitBin, repoRoot, relPath string) bool {
	out := s.runGit(ctx, gitBin, repoRoot, 4096, "diff", "--cached", "--name-status", "-z", "HEAD", "--", relPath)
	if out.err != nil || len(out.stdout) == 0 {
		return false
	}
	tokens := bytes.Split(out.stdout, []byte{0})
	return len(tokens) >= 2 && string(tokens[0]) == "D" && normalizeGitPath(string(tokens[1])) == relPath
}

func whitespaceFlags(mode string) []string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "eol":
		return []string{"--ignore-space-at-eol"}
	case "all":
		return []string{"-w"}
	default:
		return nil
	}
}

func (s *Service) readHeadFile(ctx context.Context, gitBin, repoRoot, path string) (exists bool, data []byte, tooLarge bool, err error) {
	// Locale-independent existence probe: ls-tree succeeds with empty stdout iff
	// the exact literal path is absent from HEAD.
	treeOut := s.runGit(ctx, gitBin, repoRoot, 64<<10, "ls-tree", "-z", "HEAD", "--", path)
	if treeOut.err != nil {
		if ctx.Err() != nil {
			return false, nil, false, errors.New("检查 HEAD 文件记录超时")
		}
		return false, nil, false, fmt.Errorf("检查 HEAD 文件记录失败: %s", firstNonEmpty(treeOut.stderr, treeOut.err.Error()))
	}
	if len(bytes.TrimRight(treeOut.stdout, "\x00")) == 0 {
		return false, nil, false, nil
	}

	out := s.runGit(ctx, gitBin, repoRoot, MaxFullFileBytes+1, "show", "HEAD:"+path)
	if out.err != nil {
		if ctx.Err() != nil {
			return false, nil, false, errors.New("读取 HEAD 基线文件超时")
		}
		return false, nil, false, fmt.Errorf("读取 HEAD 基线文件失败: %s", firstNonEmpty(out.stderr, out.err.Error()))
	}
	if out.stdoutTruncated || len(out.stdout) > MaxFullFileBytes {
		return true, out.stdout, true, nil
	}
	return true, out.stdout, false, nil
}

func readWorkingFile(repoRoot, relPath string, limit int) (exists bool, data []byte, tooLarge bool, notice string, err error) {
	fullPath, err := resolveInsideRepo(repoRoot, relPath)
	if err != nil {
		return false, nil, false, "", err
	}
	// Verify every path segment under repoRoot does not traverse a symlink or
	// reparse point redirecting outside the workspace.
	parts := strings.Split(relPath, "/")
	walkPath := repoRoot
	for i, part := range parts {
		walkPath = filepath.Join(walkPath, part)
		info, statErr := os.Lstat(walkPath)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				return false, nil, false, "", nil
			}
			return false, nil, false, "", fmt.Errorf("读取工作区文件失败: %w", statErr)
		}
		isLeaf := i == len(parts)-1
		if info.Mode()&os.ModeSymlink != 0 || isReparsePoint(walkPath) {
			if isLeaf {
				return true, nil, false, "符号链接条目暂不支持内联文本对比", nil
			}
			return true, nil, false, "路径包含目录链接或重定向，已跳过读取", nil
		}
		if isLeaf {
			if info.IsDir() {
				return true, nil, false, "子模块或目录条目暂不支持文本对比", nil
			}
		} else if !info.IsDir() {
			return false, nil, false, "", nil
		}
	}

	f, openErr := os.Open(fullPath)
	if openErr != nil {
		if errors.Is(openErr, os.ErrNotExist) {
			return false, nil, false, "", nil
		}
		return false, nil, false, "", fmt.Errorf("读取工作区文件失败: %w", openErr)
	}
	defer f.Close()

	// Stream with a strict cap so concurrent file growth cannot cause unbounded reads.
	raw, readErr := io.ReadAll(io.LimitReader(f, int64(limit)+1))
	if readErr != nil {
		return false, nil, false, "", fmt.Errorf("读取工作区文件失败: %w", readErr)
	}
	if len(raw) > limit {
		sample := raw
		if len(sample) > 8192 {
			sample = sample[:8192]
		}
		return true, sample, true, "", nil
	}
	return true, raw, false, "", nil
}

func (s *Service) runRepoDiff(
	ctx context.Context,
	gitBin, repoRoot, workPath string,
	wsFlags []string,
) (hunks []Hunk, adds, dels int, isBinary bool, err error) {
	args := []string{"diff", "-U0", "--no-color", "--no-ext-diff"}
	args = append(args, wsFlags...)
	args = append(args, "HEAD", "--", workPath)
	out := s.runGit(ctx, gitBin, repoRoot, MaxDiffOutputBytes, args...)
	if out.err != nil {
		if ctx.Err() != nil {
			return nil, 0, 0, false, errors.New("读取文件差异超时")
		}
		return nil, 0, 0, false, fmt.Errorf("读取文件差异失败: %s", firstNonEmpty(out.stderr, out.err.Error()))
	}
	hunks, adds, dels, isBinary, _ = parseUnifiedDiff(out.stdout, false, 0)
	return hunks, adds, dels, isBinary, nil
}

func (s *Service) runNoIndexDiff(
	ctx context.Context,
	gitBin, repoRoot string,
	headBytes, workBytes []byte,
	wsFlags []string,
	contextLines int,
	maxRenderedLines int,
) (hunks []Hunk, adds, dels int, isBinary, exceededLines bool, err error) {
	tmpDir, tmpErr := os.MkdirTemp("", "theone-gitdiff-*")
	if tmpErr != nil {
		return nil, 0, 0, false, false, tmpErr
	}
	defer os.RemoveAll(tmpDir)
	oldTmp := filepath.Join(tmpDir, "base")
	newTmp := filepath.Join(tmpDir, "current")
	if wErr := os.WriteFile(oldTmp, headBytes, 0o600); wErr != nil {
		return nil, 0, 0, false, false, wErr
	}
	if wErr := os.WriteFile(newTmp, workBytes, 0o600); wErr != nil {
		return nil, 0, 0, false, false, wErr
	}
	args := []string{"diff", "--no-index", fmt.Sprintf("-U%d", contextLines), "--no-color", "--no-ext-diff"}
	args = append(args, wsFlags...)
	args = append(args, "--", oldTmp, newTmp)
	out := s.runGit(ctx, gitBin, repoRoot, MaxDiffOutputBytes, args...)
	// git diff --no-index exits with 1 when differences exist, 0 when identical.
	if out.err != nil && out.exitCode != 1 {
		if ctx.Err() != nil {
			return nil, 0, 0, false, false, errors.New("读取文件差异超时")
		}
		return nil, 0, 0, false, false, fmt.Errorf("读取文件差异失败: %s", firstNonEmpty(out.stderr, out.err.Error()))
	}
	if out.stdoutTruncated {
		return nil, 0, 0, false, true, nil
	}
	hunks, adds, dels, isBinary, exceededLines = parseUnifiedDiff(out.stdout, contextLines > 0, maxRenderedLines)
	return hunks, adds, dels, isBinary, exceededLines, nil
}

func (s *Service) runLargeTwoBlobDiff(
	ctx context.Context,
	gitBin, repoRoot, basePath, workPath string,
	wsFlags []string,
) (hunks []Hunk, adds, dels int, isBinary, tooLarge bool, err error) {
	headOut := s.runGit(ctx, gitBin, repoRoot, MaxDiffOutputBytes, "show", "HEAD:"+basePath)
	if headOut.err != nil {
		if ctx.Err() != nil {
			return nil, 0, 0, false, false, errors.New("读取大文件基线超时")
		}
		return nil, 0, 0, false, false, fmt.Errorf("读取大文件基线失败: %s", firstNonEmpty(headOut.stderr, headOut.err.Error()))
	}
	if headOut.stdoutTruncated {
		return nil, 0, 0, false, true, nil
	}
	workExists, workBytes, workTooLarge, workNotice, workErr := readWorkingFile(repoRoot, workPath, MaxDiffOutputBytes)
	if workErr != nil {
		return nil, 0, 0, false, false, workErr
	}
	if !workExists || workTooLarge || workNotice != "" {
		return nil, 0, 0, false, true, nil
	}
	if isBinaryContent(headOut.stdout) || isBinaryContent(workBytes) {
		return nil, 0, 0, true, false, nil
	}
	return s.runNoIndexDiff(ctx, gitBin, repoRoot, headOut.stdout, workBytes, wsFlags, 3, MaxFallbackDiffLines)
}

func (s *Service) runLargeDiff(
	ctx context.Context,
	gitBin, repoRoot, workPath string,
	wsFlags []string,
) (hunks []Hunk, adds, dels int, isBinary, tooLarge bool, err error) {
	args := []string{"diff", "-U3", "--no-color", "--no-ext-diff"}
	args = append(args, wsFlags...)
	args = append(args, "HEAD", "--", workPath)
	out := s.runGit(ctx, gitBin, repoRoot, MaxDiffOutputBytes, args...)
	if out.err != nil {
		if ctx.Err() != nil {
			return nil, 0, 0, false, false, errors.New("读取大文件差异超时")
		}
		return nil, 0, 0, false, false, fmt.Errorf("读取大文件差异失败: %s", firstNonEmpty(out.stderr, out.err.Error()))
	}
	if out.stdoutTruncated {
		return nil, 0, 0, false, true, nil
	}
	hunks, adds, dels, isBinary, exceededLines := parseUnifiedDiff(out.stdout, true, MaxFallbackDiffLines)
	if exceededLines {
		return nil, 0, 0, false, true, nil
	}
	return hunks, adds, dels, isBinary, false, nil
}

func isBinaryContent(data []byte) bool {
	if len(data) == 0 {
		return false
	}
	sample := data
	if len(sample) > 8192 {
		sample = sample[:8192]
	}
	return bytes.IndexByte(sample, 0) >= 0
}

func splitLines(data []byte) []string {
	if len(data) == 0 {
		return []string{}
	}
	text := strings.TrimSuffix(string(data), "\n")
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		lines[i] = strings.TrimSuffix(line, "\r")
	}
	return lines
}

func populateSingleSideDiff(result FileDiffResult, raw []byte, tooLarge, isAdd bool) FileDiffResult {
	label := "已删除文件"
	if isAdd {
		label = "新增文件"
	}
	if tooLarge {
		result.TooLarge = true
		result.Notice = label + "超过 512 KiB，已跳过内联预览"
		return result
	}
	lines := splitLines(raw)
	if len(lines) > MaxLineCount {
		result.TooLarge = true
		result.Notice = fmt.Sprintf("%s共 %d 行（超过 %d 行上限），已跳过内联预览", label, len(lines), MaxLineCount)
		return result
	}
	result.FullFile = true
	if isAdd {
		result.OldLines = []string{}
		result.NewLines = lines
		result.Additions = len(lines)
		if len(lines) > 0 {
			result.Hunks = []Hunk{{OldStart: 0, OldCount: 0, NewStart: 1, NewCount: len(lines)}}
		}
	} else {
		result.OldLines = lines
		result.NewLines = []string{}
		result.Deletions = len(lines)
		if len(lines) > 0 {
			result.Hunks = []Hunk{{OldStart: 1, OldCount: len(lines), NewStart: 0, NewCount: 0}}
		}
	}
	return result
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
