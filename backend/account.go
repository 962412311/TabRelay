package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"time"
)

const appCLI = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"

type accountClient struct {
	in      io.WriteCloser
	replies chan json.RawMessage
	closed  chan struct{}
	changed chan struct{}
	id      int
}

var unavailable = errors.New("无法核对账号。请确认 ChatGPT.app 中的 Codex 已登录")

func accountStart(ctx context.Context) (*accountClient, error) {
	cmd := exec.CommandContext(ctx, appCLI, "app-server", "--stdio")
	cmd.Dir, _ = os.UserHomeDir()
	in, e := cmd.StdinPipe()
	if e != nil {
		return nil, e
	}
	out, e := cmd.StdoutPipe()
	if e != nil {
		return nil, e
	}
	if cmd.Start() != nil {
		return nil, errors.New("未找到 ChatGPT.app 自带的 Codex 服务")
	}
	a := &accountClient{in: in, replies: make(chan json.RawMessage, 1), closed: make(chan struct{}), changed: make(chan struct{}, 1)}
	go func() {
		defer close(a.closed)
		defer cmd.Wait()
		defer cmd.Process.Kill()
		s := bufio.NewScanner(out)
		s.Buffer(make([]byte, 4096), 2<<20)
		for s.Scan() {
			var r struct {
				ID     *int
				Method string
				Result json.RawMessage
				Params struct{ AuthMode *string }
			}
			if json.Unmarshal(s.Bytes(), &r) != nil {
				return
			}
			if r.Method == "account/updated" {
				if r.Params.AuthMode == nil {
					return
				}
				select {
				case a.changed <- struct{}{}:
				default:
				}
			} else if r.Method == "" && r.ID != nil {
				select {
				case a.replies <- r.Result:
				default:
					return
				}
			}
		}
	}()
	if _, e = a.call("initialize", map[string]any{
		"clientInfo":   map[string]string{"name": "window_relay", "title": "WindowRelay", "version": "1.1.1"},
		"capabilities": map[string]bool{"experimentalApi": true},
	}); e != nil {
		return nil, e
	}
	_, e = io.WriteString(in, "{\"method\":\"initialized\",\"params\":{}}\n")
	return a, e
}
func (a *accountClient) call(method string, params any) (json.RawMessage, error) {
	a.id++
	if json.NewEncoder(a.in).Encode(map[string]any{"method": method, "params": params, "id": a.id}) != nil {
		return nil, unavailable
	}
	select {
	case <-a.closed:
		return nil, unavailable
	case <-time.After(6 * time.Second):
		return nil, unavailable
	case reply := <-a.replies:
		if len(reply) == 0 {
			return nil, unavailable
		}
		return reply, nil
	}
}
func (a *accountClient) identity() (string, error) {
	raw, e := a.call("account/read", map[string]bool{"refreshToken": false})
	if e != nil {
		return "", unavailable
	}
	var r struct {
		Account          struct{ Type string }
		UserID           string
		WorkspaceRouting struct {
			ChatGPTAccountID, BackendOrigin string
			AccountRoutingOverride          any
		}
	}
	if json.Unmarshal(raw, &r) != nil || r.Account.Type != "chatgpt" || r.UserID == "" || r.WorkspaceRouting.ChatGPTAccountID == "" || r.WorkspaceRouting.BackendOrigin == "" {
		return "", unavailable
	}
	b, _ := json.Marshal([]any{r.UserID, r.WorkspaceRouting})
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:]), nil
}
