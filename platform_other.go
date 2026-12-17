//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
)

// 非 Windows 平台只用于开发编译检查，不作为发布目标。
func findWebView2(string) (string, bool) { return "", true }

func fatal(title, msg string) { fmt.Fprintf(os.Stderr, "%s: %s\n", title, msg) }

// revealInFolder 打开文件所在的文件夹（非 Windows，仅开发时用）。
func revealInFolder(path string) error {
	return exec.Command("xdg-open", filepath.Dir(path)).Start()
}

func openWithDefault(path string) error {
	return exec.Command("xdg-open", path).Start()
}
