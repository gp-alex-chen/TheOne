package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

const (
	reviewSkillName         = "theone-review"
	reviewSkillFileName     = "SKILL.md"
	reviewSkillRepoPath     = ".agents/skills/theone-review/SKILL.md"
	reviewSkillRawURL       = "https://raw.githubusercontent.com/" + updateOwner + "/" + updateRepo + "/main/" + reviewSkillRepoPath
	reviewSkillPageURL      = "https://github.com/" + updateOwner + "/" + updateRepo + "/blob/main/" + reviewSkillRepoPath
	reviewSkillMaxBytes     = 64 << 10 // 64 KiB
	reviewSkillFetchTimeout = 15 * time.Second
	reviewSkillUserAgent    = "TheOne-skill-fetcher"
)

type fetchedReviewSkill struct {
	content string
	sha256  string
}

type reviewSkillTargetSpec struct {
	provider string
	name     string
	baseRel  []string
}

var reviewSkillTargets = []reviewSkillTargetSpec{
	{provider: "antigravity", name: "Antigravity", baseRel: []string{".gemini", "config"}},
	{provider: "claude", name: "Claude Code", baseRel: []string{".claude"}},
	{provider: "codex", name: "Codex", baseRel: []string{".codex"}},
}

// ReviewSkillTargetStatus describes local installation state for one agent CLI.
type ReviewSkillTargetStatus struct {
	Provider      string `json:"provider"`
	Name          string `json:"name"`
	Path          string `json:"path"`
	Installed     bool   `json:"installed"`
	Conflict      bool   `json:"conflict,omitempty"`
	SHA256        string `json:"sha256,omitempty"`
	MatchesRemote bool   `json:"matchesRemote,omitempty"`
	Error         string `json:"error,omitempty"`
}

// ReviewSkillState reports local target status and any user-fetched GitHub preview.
type ReviewSkillState struct {
	SkillName     string                    `json:"skillName"`
	SourceURL     string                    `json:"sourceUrl"`
	RawURL        string                    `json:"rawUrl"`
	RemoteFetched bool                      `json:"remoteFetched"`
	RemoteContent string                    `json:"remoteContent,omitempty"`
	RemoteSHA256  string                    `json:"remoteSha256,omitempty"`
	Targets       []ReviewSkillTargetStatus `json:"targets"`
}

func (a *App) reviewSkillHomeDir() (string, error) {
	if a.review.skillHomeDirFn != nil {
		return a.review.skillHomeDirFn()
	}
	return userHomeDir()
}

func (a *App) reviewSkillURLs() (rawURL, pageURL string) {
	rawURL = a.review.skillRawURL
	if rawURL == "" {
		rawURL = reviewSkillRawURL
	}
	pageURL = a.review.skillPageURL
	if pageURL == "" {
		pageURL = reviewSkillPageURL
	}
	return rawURL, pageURL
}

func (a *App) reviewSkillClient() *http.Client {
	if a.review.skillHTTPClient != nil {
		return a.review.skillHTTPClient
	}
	return &http.Client{
		Timeout: reviewSkillFetchTimeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("重定向次数过多")
			}
			if !isAllowedSkillHost(req.URL) {
				return fmt.Errorf("拒绝跳转到不受信任地址: %s", req.URL.Host)
			}
			return nil
		},
	}
}

func isAllowedSkillHost(u *url.URL) bool {
	if u == nil || !strings.EqualFold(u.Scheme, "https") {
		return false
	}
	switch strings.ToLower(u.Hostname()) {
	case "raw.githubusercontent.com", "github.com", "objects.githubusercontent.com":
		return true
	default:
		return false
	}
}

func lookupReviewSkillTarget(providerID string) (reviewSkillTargetSpec, bool) {
	id := strings.ToLower(strings.TrimSpace(providerID))
	for _, spec := range reviewSkillTargets {
		if spec.provider == id {
			return spec, true
		}
	}
	return reviewSkillTargetSpec{}, false
}

func reviewSkillPaths(home string, spec reviewSkillTargetSpec) (baseDir, skillsDir, skillDir, filePath string) {
	parts := append([]string{home}, spec.baseRel...)
	baseDir = filepath.Join(parts...)
	skillsDir = filepath.Join(baseDir, "skills")
	skillDir = filepath.Join(skillsDir, reviewSkillName)
	filePath = filepath.Join(skillDir, reviewSkillFileName)
	return baseDir, skillsDir, skillDir, filePath
}

func hashReviewSkillBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func validateReviewSkillContent(raw []byte) (string, string, error) {
	if len(raw) == 0 {
		return "", "", errors.New("拉取到的 Skill 内容为空")
	}
	if len(raw) > reviewSkillMaxBytes {
		return "", "", fmt.Errorf("Skill 内容超过 %d KiB 上限", reviewSkillMaxBytes>>10)
	}
	if !utf8.Valid(raw) {
		return "", "", errors.New("Skill 内容不是有效的 UTF-8 文本")
	}
	if bytes.IndexByte(raw, 0) >= 0 {
		return "", "", errors.New("Skill 内容包含非法空字节")
	}
	trimmed := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	normalized := strings.ReplaceAll(string(trimmed), "\r\n", "\n")
	if name, ok := parseReviewSkillFrontmatterName(normalized); !ok || name != reviewSkillName {
		return "", "", errors.New("Skill 内容缺少唯一且合法的顶层 name: theone-review frontmatter，已拒绝加载")
	}
	return normalized, hashReviewSkillBytes([]byte(normalized)), nil
}

// parseReviewSkillFrontmatterName parses the full YAML frontmatter with yaml.v3
// and requires a valid top-level mapping containing a unique string `name` key.
func parseReviewSkillFrontmatterName(text string) (string, bool) {
	if !strings.HasPrefix(text, "---\n") {
		return "", false
	}
	rest := text[len("---\n"):]
	lines := strings.Split(rest, "\n")
	endIdx := -1
	for i, line := range lines {
		if line == "---" || line == "..." {
			endIdx = i
			break
		}
	}
	if endIdx < 0 {
		return "", false
	}
	header := strings.Join(lines[:endIdx], "\n")
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(header), &doc); err != nil {
		return "", false
	}
	if doc.Kind != yaml.DocumentNode || len(doc.Content) != 1 {
		return "", false
	}
	root := doc.Content[0]
	if root.Kind != yaml.MappingNode || len(root.Content)%2 != 0 {
		return "", false
	}
	nameCount := 0
	foundName := ""
	for i := 0; i < len(root.Content); i += 2 {
		k, v := root.Content[i], root.Content[i+1]
		if k.Kind != yaml.ScalarNode || k.ShortTag() != "!!str" {
			continue
		}
		if k.Value != "name" {
			continue
		}
		nameCount++
		if nameCount > 1 {
			return "", false
		}
		if v.Kind != yaml.ScalarNode || v.ShortTag() != "!!str" {
			return "", false
		}
		foundName = v.Value
	}
	if nameCount != 1 || foundName == "" {
		return "", false
	}
	return foundName, true
}

func inspectReviewSkillTarget(home string, spec reviewSkillTargetSpec, remote *fetchedReviewSkill) ReviewSkillTargetStatus {
	_, _, _, filePath := reviewSkillPaths(home, spec)
	status := ReviewSkillTargetStatus{
		Provider: spec.provider,
		Name:     spec.name,
		Path:     filePath,
	}
	dir, err := openSkillDirWalk(home, spec, false)
	if err != nil {
		status.Conflict = true
		status.Error = err.Error()
		return status
	}
	if dir == nil {
		return status
	}
	defer dir.Close()

	data, exists, err := readSkillFileInDir(dir, reviewSkillFileName, reviewSkillMaxBytes)
	if err != nil {
		status.Conflict = true
		status.Error = err.Error()
		return status
	}
	if !exists {
		return status
	}
	_, localHash, err := validateReviewSkillContent(data)
	if err != nil {
		status.Conflict = true
		status.Error = "目标位置已存在非 theone-review 的同名文件，为避免误覆盖或误删，请手动检查后再操作"
		return status
	}
	status.Installed = true
	status.SHA256 = localHash
	if remote != nil && status.SHA256 == remote.sha256 {
		status.MatchesRemote = true
	}
	return status
}

func (a *App) buildReviewSkillState() (ReviewSkillState, error) {
	home, err := a.reviewSkillHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ReviewSkillState{}, errors.New("无法确定用户主目录")
	}
	rawURL, pageURL := a.reviewSkillURLs()
	a.review.skillMu.Lock()
	var remote *fetchedReviewSkill
	if a.review.skillSnapshot != nil {
		copied := *a.review.skillSnapshot
		remote = &copied
	}
	a.review.skillMu.Unlock()

	out := ReviewSkillState{
		SkillName: reviewSkillName,
		SourceURL: pageURL,
		RawURL:    rawURL,
		Targets:   make([]ReviewSkillTargetStatus, 0, len(reviewSkillTargets)),
	}
	if remote != nil {
		out.RemoteFetched = true
		out.RemoteContent = remote.content
		out.RemoteSHA256 = remote.sha256
	}
	for _, spec := range reviewSkillTargets {
		out.Targets = append(out.Targets, inspectReviewSkillTarget(home, spec, remote))
	}
	return out, nil
}

// GetReviewSkillState inspects local Agent global skill directories without
// making any network requests or writing any files.
func (a *App) GetReviewSkillState() (ReviewSkillState, error) {
	return a.buildReviewSkillState()
}

// FetchReviewSkillFromGitHub downloads SKILL.md from the public GitHub repository
// so the user can inspect the full text before opting in to installation.
func (a *App) FetchReviewSkillFromGitHub() (ReviewSkillState, error) {
	rawURL, _ := a.reviewSkillURLs()
	ctx, cancel := context.WithTimeout(context.Background(), reviewSkillFetchTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return ReviewSkillState{}, fmt.Errorf("构造拉取请求失败: %w", err)
	}
	req.Header.Set("User-Agent", reviewSkillUserAgent)
	req.Header.Set("Accept", "text/plain; charset=utf-8")

	resp, err := a.reviewSkillClient().Do(req)
	if err != nil {
		return ReviewSkillState{}, fmt.Errorf("从 GitHub 拉取 Skill 失败: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		if resp.StatusCode == http.StatusNotFound {
			return ReviewSkillState{}, errors.New("GitHub 仓库尚未发布该 Skill 文件（HTTP 404）")
		}
		return ReviewSkillState{}, fmt.Errorf("GitHub 返回 HTTP %s", resp.Status)
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, reviewSkillMaxBytes+1))
	if err != nil {
		return ReviewSkillState{}, fmt.Errorf("读取 Skill 内容失败: %w", err)
	}
	content, hash, err := validateReviewSkillContent(raw)
	if err != nil {
		return ReviewSkillState{}, err
	}

	a.review.skillMu.Lock()
	a.review.skillSnapshot = &fetchedReviewSkill{content: content, sha256: hash}
	a.review.skillMu.Unlock()

	return a.buildReviewSkillState()
}

// InstallReviewSkill writes the exact previously fetched and user-reviewed
// GitHub SKILL.md snapshot into the selected Agent's global skills directory.
// expectedLocalHash locks the local file state seen by the user: empty requires
// the target file to still not exist; non-empty requires an existing valid
// theone-review SKILL.md matching that exact hash.
func (a *App) InstallReviewSkill(providerID, expectedRemoteHash, expectedLocalHash string) (ReviewSkillState, error) {
	spec, ok := lookupReviewSkillTarget(providerID)
	if !ok {
		return ReviewSkillState{}, errors.New("不支持的 Agent 目标")
	}
	expectedRemoteHash = strings.ToLower(strings.TrimSpace(expectedRemoteHash))
	expectedLocalHash = strings.ToLower(strings.TrimSpace(expectedLocalHash))
	if expectedRemoteHash == "" {
		return ReviewSkillState{}, errors.New("请先从 GitHub 拉取并核对 Skill 内容后再安装")
	}

	a.review.skillMu.Lock()
	var snap *fetchedReviewSkill
	if a.review.skillSnapshot != nil {
		copied := *a.review.skillSnapshot
		snap = &copied
	}
	a.review.skillMu.Unlock()

	if snap == nil {
		return ReviewSkillState{}, errors.New("尚未拉取 Skill 内容，请先点击「从 GitHub 拉取并查看」")
	}
	if snap.sha256 != expectedRemoteHash {
		return ReviewSkillState{}, errors.New("预览内容已变化，请核对最新内容后再安装")
	}

	home, err := a.reviewSkillHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ReviewSkillState{}, errors.New("无法确定用户主目录")
	}
	dir, err := openSkillDirWalk(home, spec, true)
	if err != nil {
		return ReviewSkillState{}, err
	}
	defer dir.Close()

	if expectedLocalHash == "" {
		if err := createExclusiveFileInDir(dir, reviewSkillFileName, []byte(snap.content)); err != nil {
			if errors.Is(err, errSkillTargetExists) {
				return ReviewSkillState{}, errors.New("目标位置已出现同名文件，已取消安装，请刷新核对后再决定")
			}
			return ReviewSkillState{}, fmt.Errorf("写入 Skill 失败: %w", err)
		}
		return a.buildReviewSkillState()
	}

	existing, exists, err := readSkillFileInDir(dir, reviewSkillFileName, reviewSkillMaxBytes)
	if err != nil {
		return ReviewSkillState{}, fmt.Errorf("核验本机 Skill 失败: %w", err)
	}
	if !exists {
		return ReviewSkillState{}, errors.New("本机 Skill 文件已被移除，请刷新后重新安装")
	}
	_, currentHash, err := validateReviewSkillContent(existing)
	if err != nil {
		return ReviewSkillState{}, errors.New("目标位置文件不是合法的 theone-review Skill，已取消覆盖")
	}
	if currentHash != expectedLocalHash {
		return ReviewSkillState{}, errors.New("本机 Skill 文件已发生变化，请刷新确认后再覆盖更新")
	}
	if err := replaceSkillFileInDir(dir, reviewSkillFileName, []byte(snap.content)); err != nil {
		return ReviewSkillState{}, fmt.Errorf("替换 SKILL.md 失败: %w", err)
	}
	return a.buildReviewSkillState()
}

// UninstallReviewSkill removes only a verified theone-review SKILL.md matching
// the exact local hash seen by the user, plus its directory when empty.
func (a *App) UninstallReviewSkill(providerID, expectedLocalHash string) (ReviewSkillState, error) {
	spec, ok := lookupReviewSkillTarget(providerID)
	if !ok {
		return ReviewSkillState{}, errors.New("不支持的 Agent 目标")
	}
	expectedLocalHash = strings.ToLower(strings.TrimSpace(expectedLocalHash))
	if expectedLocalHash == "" {
		return ReviewSkillState{}, errors.New("缺少本机 Skill 版本校验信息，请刷新后重试")
	}
	home, err := a.reviewSkillHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ReviewSkillState{}, errors.New("无法确定用户主目录")
	}
	dir, err := openSkillDirWalk(home, spec, false)
	if err != nil {
		return ReviewSkillState{}, err
	}
	if dir == nil {
		return ReviewSkillState{}, errors.New("本机未找到已安装的 theone-review Skill，请刷新状态")
	}
	skillDirPath := dir.path
	existing, exists, err := readSkillFileInDir(dir, reviewSkillFileName, reviewSkillMaxBytes)
	if err != nil {
		dir.Close()
		return ReviewSkillState{}, fmt.Errorf("核验本机 Skill 失败: %w", err)
	}
	if !exists {
		dir.Close()
		return ReviewSkillState{}, errors.New("本机未找到已安装的 theone-review Skill，请刷新状态")
	}
	_, currentHash, err := validateReviewSkillContent(existing)
	if err != nil {
		dir.Close()
		return ReviewSkillState{}, errors.New("目标位置文件不是合法的 theone-review Skill，已取消卸载")
	}
	if currentHash != expectedLocalHash {
		dir.Close()
		return ReviewSkillState{}, errors.New("本机 Skill 文件已发生变化，请刷新确认后再卸载")
	}
	if err := deleteSkillFileInDir(dir, reviewSkillFileName); err != nil {
		dir.Close()
		return ReviewSkillState{}, fmt.Errorf("删除 SKILL.md 失败: %w", err)
	}
	dir.Close()
	// Only removes skillDir if it is now empty; keeps user-added files safe.
	_ = os.Remove(skillDirPath)
	return a.buildReviewSkillState()
}
