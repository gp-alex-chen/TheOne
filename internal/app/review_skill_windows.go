//go:build windows

package app

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	errSkillTargetExists   = errors.New("目标位置已存在同名文件")
	errSkillTargetNotFound = errors.New("目标文件不存在")
	errSkillFileTooLarge   = errors.New("已存在的文件超过大小限制")
)

type skillDirHandle struct {
	handles []windows.Handle
	home    string
	spec    reviewSkillTargetSpec
	path    string
}

func (d *skillDirHandle) leaf() windows.Handle {
	if d == nil || len(d.handles) == 0 {
		return 0
	}
	return d.handles[len(d.handles)-1]
}

func (d *skillDirHandle) Close() {
	if d == nil {
		return
	}
	for i := len(d.handles) - 1; i >= 0; i-- {
		if d.handles[i] != 0 && d.handles[i] != windows.InvalidHandle {
			_ = windows.CloseHandle(d.handles[i])
		}
	}
	d.handles = nil
}

func openSkillRootHandle(home string) (windows.Handle, error) {
	cleaned, err := filepath.Abs(strings.TrimSpace(home))
	if err != nil {
		return 0, err
	}
	ptr, err := windows.UTF16PtrFromString(cleaned)
	if err != nil {
		return 0, err
	}
	h, err := windows.CreateFile(
		ptr,
		windows.FILE_LIST_DIRECTORY|windows.FILE_TRAVERSE|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		return 0, err
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		_ = windows.CloseHandle(h)
		return 0, err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		_ = windows.CloseHandle(h)
		return 0, errors.New("用户主目录无效")
	}
	return h, nil
}

func openSkillRelative(parent windows.Handle, name string, access, disposition uint32, directory bool) (windows.Handle, error) {
	objectName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return 0, err
	}
	attrs := &windows.OBJECT_ATTRIBUTES{
		RootDirectory: parent,
		ObjectName:    objectName,
		Attributes:    windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE,
	}
	attrs.Length = uint32(unsafe.Sizeof(*attrs))
	options := uint32(windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT)
	if directory {
		options |= windows.FILE_DIRECTORY_FILE
	} else {
		options |= windows.FILE_NON_DIRECTORY_FILE
	}
	var h windows.Handle
	var status windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(
		&h,
		access,
		attrs,
		&status,
		nil,
		windows.FILE_ATTRIBUTE_NORMAL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		disposition,
		options,
		0,
		0,
	)
	if err != nil {
		if native, ok := err.(windows.NTStatus); ok {
			err = native.Errno()
		}
		if errors.Is(err, windows.ERROR_STOPPED_ON_SYMLINK) || errors.Is(err, windows.ERROR_CANT_RESOLVE_FILENAME) {
			return 0, fmt.Errorf("检测到符号链接或重定向点，已拒绝访问: %s", name)
		}
		return 0, &os.PathError{Op: "open", Path: name, Err: err}
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		_ = windows.CloseHandle(h)
		return 0, err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		_ = windows.CloseHandle(h)
		return 0, fmt.Errorf("检测到符号链接或重定向点，已拒绝访问: %s", name)
	}
	if (info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != directory {
		_ = windows.CloseHandle(h)
		if directory {
			return 0, fmt.Errorf("目标路径不是目录: %s", name)
		}
		return 0, fmt.Errorf("目标文件不是普通文件: %s", name)
	}
	return h, nil
}

// openSkillDirWalk walks each component under home via relative NT handles,
// rejecting any symlink, junction, reparse point, or non-directory component.
// When create is false and an intermediate directory does not exist, returns (nil, nil).
func openSkillDirWalk(home string, spec reviewSkillTargetSpec, create bool) (*skillDirHandle, error) {
	root, err := openSkillRootHandle(home)
	if err != nil {
		return nil, err
	}
	dir := &skillDirHandle{handles: []windows.Handle{root}, home: home, spec: spec}
	parts := append(append([]string{}, spec.baseRel...), "skills", reviewSkillName)
	curPath := home
	for _, part := range parts {
		curPath = filepath.Join(curPath, part)
		access := uint32(windows.FILE_GENERIC_READ)
		disposition := uint32(windows.FILE_OPEN)
		if create {
			access |= windows.FILE_GENERIC_WRITE
			disposition = windows.FILE_OPEN_IF
		}
		h, err := openSkillRelative(dir.leaf(), part, access, disposition, true)
		if err != nil {
			dir.Close()
			if !create && (os.IsNotExist(err) || errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND)) {
				return nil, nil
			}
			return nil, err
		}
		dir.handles = append(dir.handles, h)
	}
	dir.path = curPath
	return dir, nil
}

func readSkillFileInDir(dir *skillDirHandle, name string, maxBytes int64) ([]byte, bool, error) {
	if dir == nil {
		return nil, false, nil
	}
	h, err := openSkillRelative(dir.leaf(), name, windows.FILE_GENERIC_READ, windows.FILE_OPEN, false)
	if err != nil {
		if os.IsNotExist(err) || errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
			return nil, false, nil
		}
		return nil, false, err
	}
	file := os.NewFile(uintptr(h), name)
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, true, err
	}
	if info.Size() > maxBytes {
		return nil, true, errSkillFileTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, true, err
	}
	if int64(len(data)) > maxBytes {
		return nil, true, errSkillFileTooLarge
	}
	return data, true, nil
}

func (d *skillDirHandle) checkLocation() error {
	if d == nil || len(d.handles) == 0 {
		return os.ErrClosed
	}
	current, err := openSkillDirWalk(d.home, d.spec, false)
	if err != nil {
		return err
	}
	if current == nil || len(current.handles) != len(d.handles) {
		if current != nil {
			current.Close()
		}
		return errors.New("目标目录在操作期间已变化，已取消操作")
	}
	defer current.Close()
	for i, handle := range d.handles {
		var before, after windows.ByHandleFileInformation
		if err = windows.GetFileInformationByHandle(handle, &before); err != nil {
			return err
		}
		if err = windows.GetFileInformationByHandle(current.handles[i], &after); err != nil {
			return err
		}
		if before.VolumeSerialNumber != after.VolumeSerialNumber || before.FileIndexHigh != after.FileIndexHigh || before.FileIndexLow != after.FileIndexLow {
			return errors.New("目标目录在操作期间已变化，已取消操作")
		}
	}
	return nil
}

func createExclusiveFileInDir(dir *skillDirHandle, name string, data []byte) error {
	h, err := openSkillRelative(dir.leaf(), name, windows.FILE_GENERIC_WRITE|windows.FILE_GENERIC_READ|windows.DELETE, windows.FILE_CREATE, false)
	if err != nil {
		if os.IsExist(err) || errors.Is(err, windows.ERROR_FILE_EXISTS) || errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
			return errSkillTargetExists
		}
		return err
	}
	file := os.NewFile(uintptr(h), name)
	if _, err := file.Write(data); err != nil {
		_ = markHandleForDelete(h)
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = markHandleForDelete(h)
		_ = file.Close()
		return err
	}
	return file.Close()
}

func markHandleForDelete(h windows.Handle) error {
	type fileDispositionInfo struct {
		DeleteFile byte
	}
	info := fileDispositionInfo{DeleteFile: 1}
	return windows.SetFileInformationByHandle(h, windows.FileDispositionInfo, (*byte)(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)))
}

func randomSkillTempName() (string, error) {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return ".SKILL.md.tmp-" + hex.EncodeToString(raw[:]), nil
}

func replaceSkillFileInDir(dir *skillDirHandle, name string, data []byte) error {
	tmpName, err := randomSkillTempName()
	if err != nil {
		return err
	}
	if err := createExclusiveFileInDir(dir, tmpName, data); err != nil {
		return err
	}
	tmpPath := filepath.Join(dir.path, tmpName)
	dstPath := filepath.Join(dir.path, name)
	cleaned := false
	defer func() {
		if !cleaned {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := dir.checkLocation(); err != nil {
		return err
	}
	// Re-verify destination is still a non-reparse regular file right before replace.
	h, err := openSkillRelative(dir.leaf(), name, windows.FILE_READ_ATTRIBUTES|windows.SYNCHRONIZE, windows.FILE_OPEN, false)
	if err != nil {
		return err
	}
	_ = windows.CloseHandle(h)
	if err := os.Rename(tmpPath, dstPath); err != nil {
		return err
	}
	cleaned = true
	return dir.checkLocation()
}

func deleteSkillFileInDir(dir *skillDirHandle, name string) error {
	h, err := openSkillRelative(dir.leaf(), name, windows.DELETE|windows.FILE_READ_ATTRIBUTES|windows.SYNCHRONIZE, windows.FILE_OPEN, false)
	if err != nil {
		if os.IsNotExist(err) || errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			return errSkillTargetNotFound
		}
		return err
	}
	defer windows.CloseHandle(h)
	if err := dir.checkLocation(); err != nil {
		return err
	}
	return markHandleForDelete(h)
}
