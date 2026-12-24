package antigravity

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
	"golang.org/x/sys/windows"
)

// The helper observes the AG ancestor that invoked this status command. The
// stdin payload cannot supply its own process proof.
func observeFileProcess() (uint32, uint64) {
	expected := os.Getenv("THEONE_AGY_EXE")
	if !filepath.IsAbs(expected) {
		return 0, 0
	}
	parents, err := winproc.ParentSnapshot()
	if err != nil {
		return 0, 0
	}
	pid := uint32(os.Getpid())
	for i := 0; i < 12; i++ {
		pid = parents[pid]
		if pid == 0 {
			break
		}
		h, path, created, err := winproc.OpenIdentity(pid)
		if err == nil {
			windows.CloseHandle(h)
			if strings.EqualFold(filepath.Clean(path), filepath.Clean(expected)) {
				return pid, created
			}
		}
	}
	return 0, 0
}

func guardFileProcess(pid uint32, created uint64, bin string, root int) (func() bool, func(), error) {
	if pid == 0 || created == 0 || root <= 0 {
		return nil, nil, errors.New("尚未取得 AG 原生进程，请等待状态更新")
	}
	parents, err := winproc.ParentSnapshot()
	if err != nil {
		return nil, nil, err
	}
	belongs := pid == uint32(root)
	ancestor := pid
	for i := 0; i < 24 && !belongs; i++ {
		ancestor = parents[ancestor]
		if ancestor == 0 {
			break
		}
		belongs = ancestor == uint32(root)
	}
	if !belongs {
		return nil, nil, errors.New("AG 进程不属于当前终端")
	}
	h, path, actual, err := winproc.OpenIdentity(pid)
	if err != nil {
		return nil, nil, errors.New("AG 原生进程已退出")
	}
	closeHandle := func() { windows.CloseHandle(h) }
	if created != actual || !strings.EqualFold(filepath.Clean(path), filepath.Clean(bin)) {
		closeHandle()
		return nil, nil, errors.New("AG 原生进程已变化")
	}
	alive := func() bool {
		state, e := windows.WaitForSingleObject(h, 0)
		return e == nil && state == uint32(windows.WAIT_TIMEOUT)
	}
	if !alive() {
		closeHandle()
		return nil, nil, errors.New("AG 已退出，未向 Shell 输入")
	}
	return alive, closeHandle, nil
}
