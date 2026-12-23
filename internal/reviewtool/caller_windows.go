//go:build windows

package reviewtool

import (
	"errors"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

func processParents() (map[uint32]uint32, error) {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(snapshot)
	parents := map[uint32]uint32{}
	entry := windows.ProcessEntry32{}
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err = windows.Process32First(snapshot, &entry); err != nil {
		return nil, err
	}
	for {
		parents[entry.ProcessID] = entry.ParentProcessID
		err = windows.Process32Next(snapshot, &entry)
		if errors.Is(err, windows.ERROR_NO_MORE_FILES) {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	return parents, nil
}

func processImageAndStart(pid uint32) (string, uint64, error) {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return "", 0, err
	}
	defer windows.CloseHandle(h)
	var created, exited, kernel, user windows.Filetime
	if err = windows.GetProcessTimes(h, &created, &exited, &kernel, &user); err != nil {
		return "", 0, err
	}
	var buf [32768]uint16
	n := uint32(len(buf))
	if err = windows.QueryFullProcessImageName(h, 0, &buf[0], &n); err != nil {
		return "", 0, err
	}
	return windows.UTF16ToString(buf[:n]), uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime), nil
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
	parents, err := processParents()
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
