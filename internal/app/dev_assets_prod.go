//go:build !devtools

package app

import (
	"context"
	"io/fs"

	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
)

const FrontendDirEnv = "THEONE_FRONTEND_DIR"

func ConfigureDevFrontend(_ *App, embedded fs.FS, _ string) (*assetserver.Options, string) {
	return &assetserver.Options{Assets: embedded}, ""
}

func (a *App) startDevCSSWatch(context.Context) {}
