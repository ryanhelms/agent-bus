//go:build !windows

package service

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
)

func setDetachedSysProcAttr(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid: true,
	}
}

func signalTerminatePID(pid int) error {
	if pid <= 0 {
		return nil
	}
	return syscall.Kill(pid, syscall.SIGTERM)
}

// isProcStatDead parses a Linux `/proc/<pid>/stat` line and returns true when
// the process state is Zombie ('Z') or Dead ('X'/'x'). In Linux containers where
// PID 1 does not reap orphaned children, `kill(pid, 0)` still succeeds on zombies.
func isProcStatDead(stat string) bool {
	idx := strings.LastIndexByte(stat, ')')
	if idx < 0 || idx+1 >= len(stat) {
		return false
	}
	rest := strings.TrimSpace(stat[idx+1:])
	if len(rest) == 0 {
		return false
	}
	return rest[0] == 'Z' || rest[0] == 'X' || rest[0] == 'x'
}

func isPIDAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	if err != nil && err != syscall.EPERM {
		return false
	}
	if runtime.GOOS == "linux" {
		raw, rErr := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		if rErr != nil {
			if os.IsNotExist(rErr) {
				return false
			}
			return true
		}
		if isProcStatDead(string(raw)) {
			return false
		}
	}
	return true
}
