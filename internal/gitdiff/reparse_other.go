//go:build !windows

package gitdiff

func isReparsePoint(string) bool { return false }
