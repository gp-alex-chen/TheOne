//go:build windows

package winproc

import (
	"errors"
	"unsafe"

	"golang.org/x/sys/windows"
)

// ParentSnapshot maps each process ID to its parent at snapshot time.
func ParentSnapshot() (map[uint32]uint32, error) {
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

// OpenIdentity returns a process handle, its image path and its creation time.
// The caller must close the handle on success.
func OpenIdentity(pid uint32) (windows.Handle, string, uint64, error) {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return 0, "", 0, err
	}
	fail := func(e error) (windows.Handle, string, uint64, error) { windows.CloseHandle(h); return 0, "", 0, e }
	var created, exited, kernel, user windows.Filetime
	if err = windows.GetProcessTimes(h, &created, &exited, &kernel, &user); err != nil {
		return fail(err)
	}
	var path [32768]uint16
	n := uint32(len(path))
	if err = windows.QueryFullProcessImageName(h, 0, &path[0], &n); err != nil {
		return fail(err)
	}
	return h, windows.UTF16ToString(path[:n]), uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime), nil
}
