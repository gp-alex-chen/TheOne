//go:build windows

package notify

import (
	"syscall"
	"time"
)

var (
	beepMessageProc = badgeUser32.NewProc("MessageBeep")
	beepKernel32    = syscall.NewLazyDLL("kernel32.dll")
	beepToneProc    = beepKernel32.NewProc("Beep")
)

func Beep() {
	go func() {
		beepMessageProc.Call(0x40)
		for _, f := range []int{880, 1108, 1319} {
			beepToneProc.Call(uintptr(f), 140)
			time.Sleep(30 * time.Millisecond)
		}
	}()
}
