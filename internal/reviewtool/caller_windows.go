//go:build windows

package reviewtool

import (
	"errors"
	"path/filepath"
	"strings"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
	"golang.org/x/sys/windows"
)

func processImageAndStart(pid uint32) (string, uint64, error) {
	h, path, created, err := winproc.OpenIdentity(pid)
	if err == nil {
		windows.CloseHandle(h)
	}
	return path, created, err
}

// VerifyClientProcess ensures the named-pipe caller is the exact TheOne helper
// executable spawned inside the owning ConPTY process tree after the root began.
func VerifyClientProcess(rootPID int, clientPID uint32, expectedExe string) error {
	if rootPID <= 0 || clientPID == 0 || !filepath.IsAbs(expectedExe) {
		return errors.New("无法核验调用方终端进程")
	}
	_, rootStart, err := processImageAndStart(uint32(rootPID))
	if err != nil {
		return errors.New("源终端进程已退出")
	}
	clientExe, clientStart, err := processImageAndStart(clientPID)
	if err != nil {
		return errors.New("无法读取审核助手进程信息")
	}
	if !strings.EqualFold(filepath.Clean(clientExe), filepath.Clean(expectedExe)) || clientStart < rootStart {
		return errors.New("审核请求未来自当前 TheOne 助手")
	}
	parents, err := winproc.ParentSnapshot()
	if err != nil {
		return err
	}
	ancestor := parents[clientPID]
	for i := 0; i < 24 && ancestor != 0 && ancestor != uint32(rootPID); i++ {
		ancestor = parents[ancestor]
	}
	if ancestor != uint32(rootPID) {
		return errors.New("调用进程不属于当前终端会话")
	}
	return nil
}
