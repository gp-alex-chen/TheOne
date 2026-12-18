package gitdiff

import (
	"bytes"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type numstatEntry struct {
	additions int
	deletions int
	binary    bool
	oldPath   string
}

var hunkHeaderRe = regexp.MustCompile(`^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$`)

// parsePorcelainZ parses `git status --porcelain=v1 -z -uall` output.
func parsePorcelainZ(data []byte) []FileChange {
	if len(data) == 0 {
		return []FileChange{}
	}
	tokens := bytes.Split(data, []byte{0})
	byPath := make(map[string]FileChange)
	order := make([]string, 0, len(tokens))

	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if len(tok) < 4 || tok[2] != ' ' {
			continue
		}
		x, y := tok[0], tok[1]
		path := normalizeGitPath(string(tok[3:]))
		if path == "" {
			continue
		}
		oldPath := ""
		if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
			if i+1 < len(tokens) {
				i++
				oldPath = normalizeGitPath(string(tokens[i]))
			}
		}

		entry := buildFileChange(x, y, path, oldPath)
		if existing, ok := byPath[path]; ok {
			// A path deleted in index (D ) and recreated untracked in worktree (??) appears twice.
			wasDeletedAndRecreated := (existing.Status == "deleted" && entry.Untracked) ||
				(entry.Status == "deleted" && existing.Untracked)
			existing.Status = "modified"
			existing.Staged = existing.Staged || entry.Staged
			existing.Unstaged = true
			existing.Untracked = false
			if wasDeletedAndRecreated {
				existing.Recreated = true
			}
			if existing.OldPath == "" {
				existing.OldPath = entry.OldPath
			}
			byPath[path] = existing
			continue
		}
		byPath[path] = entry
		order = append(order, path)
	}

	result := make([]FileChange, 0, len(order))
	for _, p := range order {
		result = append(result, byPath[p])
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Untracked != result[j].Untracked {
			return !result[i].Untracked
		}
		return strings.ToLower(result[i].Path) < strings.ToLower(result[j].Path)
	})
	return result
}

func buildFileChange(x, y byte, path, oldPath string) FileChange {
	if x == '?' && y == '?' {
		return FileChange{
			Path:      path,
			Status:    "untracked",
			Untracked: true,
		}
	}
	if isConflictStatus(x, y) {
		return FileChange{
			Path:     path,
			OldPath:  oldPath,
			Status:   "conflicted",
			Staged:   x != ' ',
			Unstaged: true,
		}
	}
	staged := x != ' ' && x != '?'
	unstaged := y != ' ' && y != '?'
	status := "modified"
	switch {
	case x == 'R' || y == 'R':
		status = "renamed"
	case x == 'D' || y == 'D':
		status = "deleted"
	case x == 'A':
		status = "added"
	case x == 'C':
		status = "added"
		oldPath = ""
	}
	return FileChange{
		Path:     path,
		OldPath:  oldPath,
		Status:   status,
		Staged:   staged,
		Unstaged: unstaged,
	}
}

func isConflictStatus(x, y byte) bool {
	if x == 'U' || y == 'U' {
		return true
	}
	return (x == 'A' && y == 'A') || (x == 'D' && y == 'D')
}

func normalizeGitPath(raw string) string {
	return strings.TrimSuffix(strings.ReplaceAll(raw, "\\", "/"), "/")
}

// parseNumstatZ parses `git diff --numstat -z` output.
// Normal record:  "<add>\t<del>\t<path>\0"
// Rename record:  "<add>\t<del>\t\0<oldPath>\0<newPath>\0"
func parseNumstatZ(data []byte) map[string]numstatEntry {
	stats := make(map[string]numstatEntry)
	if len(data) == 0 {
		return stats
	}
	tokens := bytes.Split(data, []byte{0})
	for i := 0; i < len(tokens); i++ {
		tok := string(tokens[i])
		if tok == "" {
			continue
		}
		parts := strings.SplitN(tok, "\t", 3)
		if len(parts) != 3 {
			continue
		}
		var entry numstatEntry
		if parts[0] == "-" || parts[1] == "-" {
			entry.binary = true
		} else {
			entry.additions, _ = strconv.Atoi(parts[0])
			entry.deletions, _ = strconv.Atoi(parts[1])
		}
		path := normalizeGitPath(parts[2])
		if path == "" {
			if i+2 >= len(tokens) {
				break
			}
			entry.oldPath = normalizeGitPath(string(tokens[i+1]))
			i += 2
			path = normalizeGitPath(string(tokens[i]))
		}
		if path != "" {
			stats[path] = entry
		}
	}
	return stats
}

// parseUnifiedDiff parses a single-file unified diff. If maxRenderedLines > 0
// and includeLines is true, exceeding maxRenderedLines returns exceededLines=true.
func parseUnifiedDiff(data []byte, includeLines bool, maxRenderedLines int) (hunks []Hunk, adds, dels int, isBinary, exceededLines bool) {
	hunks = []Hunk{}
	if len(data) == 0 {
		return hunks, 0, 0, false, false
	}
	lines := splitLines(data)
	var current *Hunk
	oldLine, newLine := 0, 0
	fileSections := 0
	renderedLines := 0

	flush := func() {
		if current != nil {
			hunks = append(hunks, *current)
			current = nil
		}
	}

	for _, line := range lines {
		if strings.HasPrefix(line, "diff --git ") {
			fileSections++
			if fileSections > 1 {
				// Defensive single-file boundary: never mix hunks from a second file.
				flush()
				break
			}
			flush()
			continue
		}
		if current == nil && (strings.HasPrefix(line, "Binary files ") || line == "GIT binary patch") {
			return []Hunk{}, 0, 0, true, false
		}
		if strings.HasPrefix(line, "@@ ") {
			m := hunkHeaderRe.FindStringSubmatch(line)
			if m != nil {
				flush()
				osStart, _ := strconv.Atoi(m[1])
				osCount := 1
				if m[2] != "" {
					osCount, _ = strconv.Atoi(m[2])
				}
				nsStart, _ := strconv.Atoi(m[3])
				nsCount := 1
				if m[4] != "" {
					nsCount, _ = strconv.Atoi(m[4])
				}
				current = &Hunk{
					OldStart: osStart,
					OldCount: osCount,
					NewStart: nsStart,
					NewCount: nsCount,
					Header:   strings.TrimSpace(m[5]),
				}
				oldLine = osStart
				newLine = nsStart
				continue
			}
		}
		if current == nil {
			continue
		}
		if strings.HasPrefix(line, `\ No newline at end of file`) {
			continue
		}
		if len(line) == 0 {
			continue
		}
		switch line[0] {
		case '+':
			adds++
			if includeLines {
				renderedLines++
				if maxRenderedLines > 0 && renderedLines > maxRenderedLines {
					return []Hunk{}, 0, 0, false, true
				}
				current.Lines = append(current.Lines, HunkLine{
					Kind:    "add",
					NewLine: newLine,
					Text:    line[1:],
				})
			}
			newLine++
		case '-':
			dels++
			if includeLines {
				renderedLines++
				if maxRenderedLines > 0 && renderedLines > maxRenderedLines {
					return []Hunk{}, 0, 0, false, true
				}
				current.Lines = append(current.Lines, HunkLine{
					Kind:    "delete",
					OldLine: oldLine,
					Text:    line[1:],
				})
			}
			oldLine++
		case ' ':
			if includeLines {
				renderedLines++
				if maxRenderedLines > 0 && renderedLines > maxRenderedLines {
					return []Hunk{}, 0, 0, false, true
				}
				current.Lines = append(current.Lines, HunkLine{
					Kind:    "context",
					OldLine: oldLine,
					NewLine: newLine,
					Text:    line[1:],
				})
			}
			oldLine++
			newLine++
		}
	}
	flush()
	return hunks, adds, dels, false, false
}
