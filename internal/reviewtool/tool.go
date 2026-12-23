// Package reviewtool defines the narrow contract shared by native tools and
// the local CLI. Neither transport accepts targets, paths or session IDs.
package reviewtool

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"unicode/utf8"
)

type Request struct {
	Feedback    string `json:"feedback,omitempty"`
	Instruction string `json:"instruction,omitempty"`
	ResendOf    string `json:"resendOf,omitempty"`
}

type DraftRequest struct {
	Requirement string `json:"requirement"`
	Handoff     string `json:"handoff,omitempty"`
	Mode        string `json:"mode,omitempty"`
}

type Result struct {
	Status     string `json:"status"`
	Message    string `json:"message"`
	TargetName string `json:"targetName,omitempty"`
	TaskID     string `json:"taskId,omitempty"`
}

// The transport supplies the verified source and a live guard, never the model.
type Submit func(ctx context.Context, child string, req Request, check func() error) Result

// DraftSubmit opens a human-confirmed review modal for the verified parent session.
type DraftSubmit func(ctx context.Context, parent string, req DraftRequest, check func() error) Result

const (
	MaxRequest     = 128 << 10
	MaxRequirement = 16 << 10
	MaxHandoff     = 8 << 10
)

func parseStrictStringObject(data []byte, invalidValueMsg string) (map[string]string, error) {
	data = bytes.TrimSpace(bytes.TrimPrefix(data, []byte("\xef\xbb\xbf")))
	if len(data) == 0 || len(data) > MaxRequest || !utf8.Valid(data) {
		return nil, errors.New("请提供 UTF-8 JSON 对象")
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	tok, err := dec.Token()
	if err != nil {
		return nil, errors.New("请提供 UTF-8 JSON 对象")
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '{' {
		return nil, errors.New("请提供 UTF-8 JSON 对象")
	}
	fields := make(map[string]string)
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return nil, errors.New("请提供 UTF-8 JSON 对象")
		}
		key, ok := keyTok.(string)
		if !ok {
			return nil, errors.New("请提供 UTF-8 JSON 对象")
		}
		if _, dup := fields[key]; dup {
			return nil, errors.New("请求参数包含重复字段")
		}
		var value *string
		if err := dec.Decode(&value); err != nil {
			return nil, errors.New(invalidValueMsg)
		}
		if value == nil || strings.IndexByte(*value, 0) >= 0 {
			return nil, errors.New(invalidValueMsg)
		}
		fields[key] = *value
	}
	endTok, err := dec.Token()
	if err != nil {
		return nil, errors.New("请提供 UTF-8 JSON 对象")
	}
	if delim, ok := endTok.(json.Delim); !ok || delim != '}' {
		return nil, errors.New("请提供 UTF-8 JSON 对象")
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("请提供 UTF-8 JSON 对象")
	}
	return fields, nil
}

func Parse(data []byte) (Request, error) {
	fields, err := parseStrictStringObject(data, "反馈参数必须是有效文本")
	if err != nil {
		return Request{}, err
	}
	var req Request
	for name, value := range fields {
		switch name {
		case "feedback":
			req.Feedback = strings.TrimSpace(value)
		case "instruction":
			req.Instruction = strings.TrimSpace(value)
		case "resendOf":
			if len(value) != 36 {
				return Request{}, errors.New("再次发送需提供上次已接收的 taskId")
			}
			req.ResendOf = value
		default:
			return Request{}, errors.New("仅支持 feedback、instruction 和 resendOf，原会话与报告由 TheOne 确定")
		}
	}
	if len(req.Feedback) > 64<<10 || len(req.Instruction) > 4<<10 {
		return Request{}, errors.New("反馈最多 64 KiB，处理要求最多 4 KiB")
	}
	return req, nil
}

func ParseDraft(data []byte) (DraftRequest, error) {
	fields, err := parseStrictStringObject(data, "审核参数必须是有效文本")
	if err != nil {
		return DraftRequest{}, err
	}
	var req DraftRequest
	for name, value := range fields {
		switch name {
		case "requirement":
			req.Requirement = strings.TrimSpace(value)
		case "handoff":
			req.Handoff = strings.TrimSpace(value)
		case "mode":
			mode := strings.TrimSpace(value)
			if mode != "" && mode != "new" && mode != "reuse" {
				return DraftRequest{}, errors.New("mode 仅支持 new 或 reuse")
			}
			req.Mode = mode
		default:
			return DraftRequest{}, errors.New("仅支持 requirement、handoff 和 mode，原会话与工作目录由 TheOne 确定")
		}
	}
	if req.Requirement == "" {
		return DraftRequest{}, errors.New("请提供本轮审核要求（requirement）")
	}
	if len(req.Requirement) > MaxRequirement {
		return DraftRequest{}, errors.New("审核要求最多 16 KiB，请精简后重试")
	}
	if len(req.Handoff) > MaxHandoff {
		return DraftRequest{}, errors.New("交付说明最多 8 KiB，请精简后重试")
	}
	return req, nil
}
