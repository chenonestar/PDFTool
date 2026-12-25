package backend

import (
	"errors"
	"os"
	"runtime"
	"syscall"
)

// fileError 把读写文件的系统错误（英文）换成看得懂、知道怎么办的说明；认不出的原样返回。
func fileError(err error) string {
	if err == nil {
		return ""
	}
	prefix := ""
	var own *wrapped
	if errors.As(err, &own) {
		prefix = own.what + "："
	}
	var no syscall.Errno
	if errors.As(err, &no) && runtime.GOOS == "windows" {
		switch no {
		case 32, 33: // ERROR_SHARING_VIOLATION、ERROR_LOCK_VIOLATION
			return prefix + "文件正被其他程序打开，请在那个程序里关闭后再试，或者另存为别的文件名"
		case 39, 112: // ERROR_HANDLE_DISK_FULL、ERROR_DISK_FULL
			return prefix + "磁盘空间不够"
		case 19: // ERROR_WRITE_PROTECT
			return prefix + "磁盘有写保护，不能写入"
		case 206: // ERROR_FILENAME_EXCED_RANGE
			return prefix + "路径太长，请换一个短一点的文件名或文件夹"
		case 123, 161: // ERROR_INVALID_NAME、ERROR_BAD_PATHNAME
			return prefix + "文件名或路径不正确"
		case 21, 53, 55, 59, 64, 67, 1167: // 设备未就绪、网络路径找不到或断开
			return prefix + "磁盘或网络位置连不上，请检查 U 盘、移动硬盘或网络"
		}
	}
	switch {
	case errors.Is(err, syscall.ENOSPC):
		return prefix + "磁盘空间不够"
	case errors.Is(err, os.ErrNotExist):
		return prefix + "找不到文件或文件夹，可能已经移动、改名或删除"
	case errors.Is(err, os.ErrPermission):
		return prefix + "没有权限，或者文件是只读的、正被其他程序打开；可以关闭其他程序后再试，或者另存到别的位置"
	}
	return err.Error()
}

// wrapped 在系统错误前加一句说明是哪一步
type wrapped struct {
	what string
	err  error
}

func (w *wrapped) Error() string { return w.what + "：" + w.err.Error() }
func (w *wrapped) Unwrap() error { return w.err }
