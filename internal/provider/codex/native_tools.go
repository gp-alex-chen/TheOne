package codex

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
)

func auxiliaryNativeThread(params json.RawMessage) bool {
	var value struct {
		Ephemeral    bool
		ThreadSource json.RawMessage
	}
	if json.Unmarshal(params, &value) != nil {
		return false
	}
	if value.Ephemeral {
		return true
	}
	if len(value.ThreadSource) > 0 && string(value.ThreadSource) != "null" {
		var source string
		return json.Unmarshal(value.ThreadSource, &source) != nil || (source != "" && source != "user")
	}
	return false
}

// registerNativeTools injects the project cwd on thread/start and thread/resume
// when omitted by the CLI, and registers theone_review when requested.
func registerNativeTools(data []byte, cwd string, enableExperimental, registerReview bool) ([]byte, error) {
	var toolSpec json.RawMessage
	if registerReview {
		toolSpec = nativeReviewTools()
	}
	return registerNativeToolsWith(data, cwd, enableExperimental, toolSpec, nil)
}

func mergeCodexShellEnv(params map[string]json.RawMessage, env map[string]string) error {
	if len(env) == 0 {
		return nil
	}
	cfg := map[string]json.RawMessage{}
	if raw := params["config"]; len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return err
		}
	}
	if rawSet, ok := cfg["shell_environment_policy.set"]; ok && len(rawSet) > 0 && string(rawSet) != "null" {
		setMap := map[string]json.RawMessage{}
		if err := json.Unmarshal(rawSet, &setMap); err != nil {
			return err
		}
		for k, v := range env {
			setMap[k], _ = json.Marshal(v)
		}
		cfg["shell_environment_policy.set"], _ = json.Marshal(setMap)
	} else {
		policy := map[string]json.RawMessage{}
		if rawPolicy := cfg["shell_environment_policy"]; len(rawPolicy) > 0 && string(rawPolicy) != "null" {
			if err := json.Unmarshal(rawPolicy, &policy); err != nil {
				return err
			}
		}
		setMap := map[string]json.RawMessage{}
		if rawSet := policy["set"]; len(rawSet) > 0 && string(rawSet) != "null" {
			if err := json.Unmarshal(rawSet, &setMap); err != nil {
				return err
			}
		}
		for k, v := range env {
			setMap[k], _ = json.Marshal(v)
		}
		policy["set"], _ = json.Marshal(setMap)
		cfg["shell_environment_policy"], _ = json.Marshal(policy)
	}
	params["config"], _ = json.Marshal(cfg)
	return nil
}

func registerNativeToolsWith(data []byte, cwd string, enableExperimental bool, toolSpec json.RawMessage, requestEnv map[string]string) ([]byte, error) {
	var msg map[string]json.RawMessage
	if json.Unmarshal(data, &msg) != nil {
		return data, nil
	}
	var method string
	json.Unmarshal(msg["method"], &method)
	switch method {
	case "initialize":
		if !enableExperimental {
			return data, nil
		}
	case "thread/start":
		if auxiliaryNativeThread(msg["params"]) || (cwd == "" && len(toolSpec) == 0 && len(requestEnv) == 0) {
			return data, nil
		}
	case "thread/resume":
		if cwd == "" && len(requestEnv) == 0 {
			return data, nil
		}
	default:
		return data, nil
	}
	params := map[string]json.RawMessage{}
	if raw := msg["params"]; len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &params); err != nil {
			return nil, err
		}
	}
	if method != "initialize" && cwd != "" && (len(params["cwd"]) == 0 || string(params["cwd"]) == "null") {
		params["cwd"], _ = json.Marshal(cwd)
	}
	if method == "initialize" {
		caps := map[string]json.RawMessage{}
		if raw := params["capabilities"]; len(raw) > 0 && string(raw) != "null" {
			if err := json.Unmarshal(raw, &caps); err != nil {
				return nil, err
			}
		}
		caps["experimentalApi"] = json.RawMessage("true")
		params["capabilities"], _ = json.Marshal(caps)
	} else {
		if method == "thread/start" && len(toolSpec) > 0 {
			var tools []json.RawMessage
			if raw := params["dynamicTools"]; len(raw) > 0 && string(raw) != "null" {
				if err := json.Unmarshal(raw, &tools); err != nil {
					return nil, err
				}
			}
			for _, raw := range tools {
				var tool struct{ Name string }
				json.Unmarshal(raw, &tool)
				if tool.Name == nativeReviewNamespace {
					return nil, errors.New("原生会话工具名称冲突，未覆盖已有工具")
				}
			}
			tools = append(tools, toolSpec)
			params["dynamicTools"], _ = json.Marshal(tools)
		}
		if len(requestEnv) > 0 {
			if err := mergeCodexShellEnv(params, requestEnv); err != nil {
				return nil, err
			}
		}
	}
	msg["params"], _ = json.Marshal(params)
	return json.Marshal(msg)
}

func (o *codexObservation) referencesReadyLocked() bool {
	return o.active && o.connected && !o.closing && o.relay != nil && o.id != "" && len(o.pending) == 0
}

type referenceScope struct {
	source            *codexObservation
	threadID          string
	epoch, generation uint64
	turnID            string
}

func (o *codexObservation) checkScope(scope *referenceScope) error {
	o.owner.mu.Lock()
	defer o.owner.mu.Unlock()
	return o.checkScopeLocked(scope)
}

// owner.mu is held; observation locks are acquired only inside this function.
func (o *codexObservation) checkScopeLocked(scope *referenceScope) error {
	if scope == nil {
		return nil
	}
	if scope.source != o || o.owner.records[o.token] != o {
		return errors.New("源终端已更换")
	}
	for _, other := range o.owner.records {
		other.mu.Lock()
		match := other.active && other.connected && other.id == scope.threadID && other.generation == scope.generation
		valid := other != o || (other.referenceEpoch == scope.epoch && other.referencesReadyLocked() && (scope.turnID == "" || (other.turnID == scope.turnID && other.turnStatus == "inProgress")))
		other.mu.Unlock()
		if other == o && (!match || !valid) {
			return errors.New("源会话身份或授权已变化，请重新调用")
		}
		if other != o && match {
			return errors.New("源会话连接不唯一")
		}
	}
	return nil
}

func (p *Live) uniqueReferenceTarget(id string) *codexObservation {
	p.mu.Lock()
	defer p.mu.Unlock()
	var result *codexObservation
	for _, o := range p.records {
		o.mu.Lock()
		match := o.active && o.connected && o.id == id
		o.mu.Unlock()
		if match {
			if result != nil {
				return nil
			}
			result = o
		}
	}
	return result
}

func (p *Live) nativeReviewScope(source *codexObservation, threadID string, turns ...string) (*referenceScope, error) {
	p.referenceMu.Lock()
	defer p.referenceMu.Unlock()
	source.mu.Lock()
	scope := &referenceScope{source: source, threadID: threadID, epoch: source.referenceEpoch, generation: source.generation}
	ready := !p.nativeTools || source.generation != 0
	validTurn := true
	if len(turns) > 0 {
		scope.turnID = turns[0]
		validTurn = scope.turnID != "" && source.turnID == scope.turnID && source.turnStatus == "inProgress"
	}
	source.mu.Unlock()
	if !ready {
		return nil, errors.New("此会话没有已确认的原生工具，请从新建会话发起")
	}
	if !validTurn {
		return nil, errors.New("源会话轮次已结束或切换，未执行工具")
	}
	if err := source.checkScope(scope); err != nil {
		return nil, err
	}
	return scope, nil
}

type nativeToolCall struct {
	id          json.RawMessage
	turnID      string
	fingerprint [32]byte
	cancel      context.CancelFunc
	result      json.RawMessage
	canceled    bool
}

type nativeReviewRuntime struct {
	p            *Live
	source       *codexObservation
	relay        *codexRelay
	mu           sync.Mutex
	replies      sync.WaitGroup
	calls        map[string]*nativeToolCall
	closed       bool
	execute      func(context.Context, *referenceScope, string, map[string]json.RawMessage) (any, error)
	review       reviewtool.Submit
	requestEnv   map[string]string
	requestAllow func(string) bool
}

func newNativeReviewRuntime(p *Live, source *codexObservation, relay *codexRelay) *nativeReviewRuntime {
	h := &nativeReviewRuntime{p: p, source: source, relay: relay, calls: map[string]*nativeToolCall{}}
	h.execute = h.executeReviewTool
	return h
}

func (h *nativeReviewRuntime) cancelAll(closing bool) {
	h.mu.Lock()
	h.closed = h.closed || closing
	var unresolved []json.RawMessage
	for _, call := range h.calls {
		wasCanceled := call.canceled
		call.canceled = true
		call.cancel()
		if !wasCanceled && !closing && len(call.result) == 0 {
			unresolved = append(unresolved, append(json.RawMessage(nil), call.id...))
		}
	}
	h.calls = map[string]*nativeToolCall{}
	h.mu.Unlock()
	for _, id := range unresolved {
		h.queueReply(id, nativeToolResult(nil, errors.New("当前会话已切换，原调用已取消；如涉及发送，其接收结果可能未知，请勿自动重试")))
	}
}

func (h *nativeReviewRuntime) Close() { h.cancelAll(true) }

func (h *nativeReviewRuntime) client(data []byte) ([]byte, error) {
	var msg observedMessage
	json.Unmarshal(data, &msg)
	if (msg.Method == "thread/start" && !auxiliaryNativeThread(msg.Params)) || msg.Method == "thread/resume" {
		h.cancelAll(false)
	}
	h.source.mu.Lock()
	dir := h.source.dir
	currentID := h.source.id
	h.source.mu.Unlock()
	if msg.Method == "thread/resume" && currentID != "" {
		dir = ""
	}
	var toolSpec json.RawMessage
	if currentID == "" && h.review != nil {
		toolSpec = nativeReviewTools()
	}
	var requestEnv map[string]string
	if h.review == nil && len(h.requestEnv) > 0 {
		allow := true
		if msg.Method == "thread/resume" && h.requestAllow != nil {
			var resumeParams struct {
				ThreadID string `json:"threadId"`
			}
			if json.Unmarshal(msg.Params, &resumeParams) == nil && resumeParams.ThreadID != "" {
				allow = h.requestAllow("codex:" + resumeParams.ThreadID)
			}
		}
		if allow {
			requestEnv = h.requestEnv
		}
	}
	return registerNativeToolsWith(data, dir, h.review != nil, toolSpec, requestEnv)
}

func nativeToolResult(value any, err error) json.RawMessage {
	var text string
	if err != nil {
		text = err.Error()
	} else {
		b, e := json.Marshal(value)
		if e != nil {
			err = e
			text = e.Error()
		} else {
			text = string(b)
		}
	}
	result, _ := json.Marshal(map[string]any{"contentItems": []any{map[string]string{"type": "inputText", "text": text}}, "success": err == nil})
	return result
}

func (h *nativeReviewRuntime) queueReply(id json.RawMessage, result json.RawMessage) {
	h.replies.Add(1)
	go func() {
		defer h.replies.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		h.reply(ctx, id, result)
	}()
}

func (h *nativeReviewRuntime) reply(ctx context.Context, id json.RawMessage, result json.RawMessage) {
	if err := h.relay.acquireWrite(ctx); err != nil {
		go h.relay.Close()
		return
	}
	defer h.relay.releaseWrite()
	data, _ := json.Marshal(map[string]any{"id": id, "result": result})
	if err := h.relay.writePacket(ctx, append(data, '\n')); err != nil {
		go h.relay.Close()
	}
}

// Return true only for our own review callback. Approvals and user MCPs remain
// on the native TUI path. Work runs off-reader so its RPC replies can be read.
func (h *nativeReviewRuntime) server(data []byte) bool {
	var msg observedMessage
	if json.Unmarshal(data, &msg) != nil {
		return false
	}
	if msg.Method != "item/tool/call" {
		if msg.Method == "turn/started" {
			var params struct{ ThreadID string }
			json.Unmarshal(msg.Params, &params)
			h.source.mu.Lock()
			same := h.source.id == params.ThreadID
			h.source.mu.Unlock()
			if same {
				h.cancelAll(false)
			}
		}
		if msg.Method == "turn/completed" || msg.Method == "serverRequest/resolved" {
			var params struct {
				ThreadID  string
				RequestID json.RawMessage
				Turn      struct{ ID string }
			}
			json.Unmarshal(msg.Params, &params)
			h.source.mu.Lock()
			sameThread := h.source.id == params.ThreadID
			h.source.mu.Unlock()
			if !sameThread {
				return false
			}
			h.mu.Lock()
			for _, call := range h.calls {
				if (msg.Method == "turn/completed" && call.turnID == params.Turn.ID) || (msg.Method == "serverRequest/resolved" && string(call.id) == string(params.RequestID)) {
					call.cancel()
					call.canceled = true
				}
			}
			h.mu.Unlock()
		}
		return false
	}
	var header struct {
		Namespace string
		Tool      string
	}
	if json.Unmarshal(msg.Params, &header) != nil || header.Namespace != nativeReviewNamespace || (h.review == nil && header.Tool != "request_review") {
		return false
	}
	var params struct {
		Namespace, Tool, ThreadID, TurnID, CallID string
		Arguments                                 map[string]json.RawMessage
	}
	if json.Unmarshal(msg.Params, &params) != nil {
		h.queueReply(msg.ID, nativeToolResult(nil, errors.New("原生工具参数格式无效，未执行")))
		return true
	}
	if params.Namespace != header.Namespace {
		return false
	}
	scope, err := h.p.nativeReviewScope(h.source, params.ThreadID, params.TurnID)
	if err == nil && (len(data) > 64<<10 || params.CallID == "" || len(params.CallID) > 256 || len(msg.ID) == 0) {
		err = errors.New("原生工具调用身份、轮次或参数无效")
	}
	if err != nil {
		h.queueReply(msg.ID, nativeToolResult(nil, err))
		return true
	}
	key := fmt.Sprintf("%d/%d/%s", scope.generation, scope.epoch, params.CallID)
	fingerprint := sha256.Sum256(msg.Params)
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return true
	}
	if old := h.calls[key]; old != nil {
		result := append(json.RawMessage(nil), old.result...)
		if old.fingerprint != fingerprint {
			result = nativeToolResult(nil, errors.New("重复工具调用参数不一致，未执行"))
		} else if len(result) == 0 && string(old.id) != string(msg.ID) {
			result = nativeToolResult(nil, errors.New("原调用仍在执行，未重复执行；结果尚未确认，请勿重试"))
		}
		h.mu.Unlock()
		if len(result) > 0 {
			h.queueReply(msg.ID, result)
		}
		return true
	}
	if len(h.calls) >= 128 {
		h.mu.Unlock()
		h.queueReply(msg.ID, nativeToolResult(nil, errors.New("本轮原生工具调用过多，未执行")))
		return true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	call := &nativeToolCall{id: append(json.RawMessage(nil), msg.ID...), turnID: params.TurnID, fingerprint: fingerprint, cancel: cancel}
	h.calls[key] = call
	h.mu.Unlock()
	go func() {
		defer cancel()
		value, err := h.execute(ctx, scope, params.Tool, params.Arguments)
		result := nativeToolResult(value, err)
		h.mu.Lock()
		current := !h.closed && h.calls[key] == call && !call.canceled
		call.result = result
		h.mu.Unlock()
		if current {
			replyCtx, replyCancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer replyCancel()
			h.reply(replyCtx, msg.ID, result)
		}
	}()
	return true
}
