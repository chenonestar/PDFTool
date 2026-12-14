//go:build !windows

package office

import (
	"errors"
	"os"
	"os/exec"
)

// 其他系统没有 COM，只能用 LibreOffice
func detectCOM() []Engine { return nil }

func convertCOM(Engine, Kind, string, string) error {
	return errors.New("只有 Windows 能调用 Office / WPS")
}

func pdfToWordCOM(Engine, string, string) error {
	return errors.New("只有 Windows 上能调用 Microsoft Word")
}

func shutdownCOM() {}

func recoverSettings([]byte) {}

func findSoffice() string {
	for _, n := range []string{"soffice", "libreoffice"} {
		if p, err := exec.LookPath(n); err == nil {
			return p
		}
	}
	for _, p := range []string{"/Applications/LibreOffice.app/Contents/MacOS/soffice", "/usr/lib/libreoffice/program/soffice", "/opt/libreoffice/program/soffice"} {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return ""
}

func hideWindow(*exec.Cmd) {}
