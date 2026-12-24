package main

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"github.com/gorilla/websocket"
	"io"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

type command struct {
	Filename string   `json:"filename,omitempty"`
	Limit    int      `json:"limit,omitempty"`
	Clip     uint32   `json:"clip,omitempty"`
	Offset   *int     `json:"offset,omitempty"`
	Total    int      `json:"total,omitempty"`
	Menu     uint32   `json:"menu,omitempty"`
	Index    *int     `json:"index,omitempty"`
	Op       string   `json:"op"`
	Frame    uint32   `json:"frame"`
	X        *float64 `json:"x,omitempty"`
	Y        *float64 `json:"y,omitempty"`
	DX       *int32   `json:"dx,omitempty"`
	DY       *int32   `json:"dy,omitempty"`
	Key      string   `json:"key,omitempty"`
	Phase    string   `json:"phase,omitempty"`
	Text     string   `json:"text,omitempty"`
}

func (c command) accepted(seen, sent uint32) bool {
	if c.Frame == 0 {
		return false
	}
	if c.Op == "ack" {
		return c.Frame == seen+1 && c.Frame <= sent
	}
	if c.Frame != seen {
		return false
	}
	switch c.Op {
	case "copy":
		return c.Clip != 0
	case "paste":
		if c.Clip == 0 || c.Offset == nil || *c.Offset < 0 || c.Total <= *c.Offset || c.Total > 20<<20 || c.Limit < 0 || c.Limit > 20<<20 ||
			(c.Key == "file") != (c.Filename != "") || len(c.Filename) > 255 || strings.ContainsAny(c.Filename, "/\\:") ||
			strings.IndexFunc(c.Filename, unicode.IsControl) >= 0 || c.Filename == "." || c.Filename == ".." ||
			(c.Key != "image" && c.Key != "file" && (c.Key != "text" || c.Total > 1<<20)) || len(c.Text) == 0 || len(c.Text) > 49152 ||
			strings.ContainsAny(c.Text, "\r\n") {
			return false
		}
		part, err := base64.StdEncoding.Strict().DecodeString(c.Text)
		return err == nil && len(part) > 0 && len(part) <= c.Total-*c.Offset
	case "menu":
		return c.Menu != 0 && c.Index != nil && *c.Index >= -1 && *c.Index < 48
	case "text":
		return c.Text != "" && len(utf16.Encode([]rune(c.Text))) <= 1000 && strings.IndexFunc(c.Text, unicode.IsControl) < 0
	case "key":
		switch c.Key {
		case "Enter", "Backspace", "Escape", "Tab", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Delete", "ShiftEnter", "SelectAll", "Undo", "Redo":
			return true
		}
		return false
	}
	if c.X == nil || c.Y == nil || *c.X < 0 || *c.Y < 0 || *c.X >= 1 || *c.Y >= 1 {
		return false
	}
	switch c.Op {
	case "click", "rightClick", "move":
		return true
	case "select":
		return c.Phase == "start" || c.Phase == "extend" || c.Phase == "end"
	case "scroll":
		return c.DX != nil && c.DY != nil && *c.DX >= -1200 && *c.DX <= 1200 && *c.DY >= -1200 && *c.DY <= 1200
	}
	return false
}

func (s *server) stream(w http.ResponseWriter, r *http.Request, codec string) {
	s.Lock()
	if s.closing || s.busy || !s.authorized(r) {
		s.Unlock()
		deny(w)
		return
	}
	s.busy = true
	s.streams.Add(1)
	expires := s.client.Expires
	s.Unlock()
	defer func() {
		s.Lock()
		s.busy = false
		s.conn = nil
		s.publish()
		s.Unlock()
		s.streams.Done()
	}()
	up := websocket.Upgrader{HandshakeTimeout: 3 * time.Second}
	ws, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	s.Lock()
	if s.closing || !s.authorized(r) {
		s.Unlock()
		return
	}
	s.conn = ws
	s.publish()
	s.Unlock()
	// busy grants this stream exclusive access to the target IDs.
	ws.SetReadLimit(52 << 10)
	// While Codex is unavailable, accept only heartbeats. Never buffer input.
	multi := strings.HasPrefix(codec, "multi/")
	for s.target(r.Context(), multi) != nil {
		ws.SetWriteDeadline(time.Now().Add(4 * time.Second))
		if ws.WriteMessage(websocket.TextMessage, []byte("waiting")) != nil {
			return
		}
		ws.SetReadDeadline(time.Now().Add(20 * time.Second))
		kind, data, err := ws.ReadMessage()
		var ping command
		if err != nil || kind != websocket.TextMessage || json.Unmarshal(data, &ping) != nil || ping.Op != "ping" || time.Now().Unix() >= expires {
			return
		}
		if ws.WriteMessage(websocket.TextMessage, []byte("pong")) != nil {
			return
		}
		time.Sleep(300 * time.Millisecond)
	}
	s.Lock()
	valid := !s.closing && s.authorized(r)
	s.Unlock()
	if !valid {
		return
	}
	if multi {
		s.multi(ws, strings.TrimPrefix(codec, "multi/"), expires)
		return
	}
	cmd := exec.Command(s.capture, "--stream", s.pid, s.window, codec)
	in, e := cmd.StdinPipe()
	if e != nil {
		return
	}
	defer in.Close()
	out, e := cmd.StdoutPipe()
	if e != nil {
		return
	}
	defer out.Close()
	if cmd.Start() != nil {
		return
	}
	var sent atomic.Uint32
	var mu sync.Mutex
	send := func(kind int, data []byte) bool {
		mu.Lock()
		defer mu.Unlock()
		ws.SetWriteDeadline(time.Now().Add(4 * time.Second))
		return ws.WriteMessage(kind, data) == nil
	}
	complete := make(chan struct{})
	go func() {
		defer close(complete)
		defer ws.Close()
		var header [4]byte
		var buffer []byte
		for {
			if _, err := io.ReadFull(out, header[:]); err != nil {
				return
			}
			size := binary.BigEndian.Uint32(header[:])
			if size < 6 || size > (20<<20)+265 {
				return
			}
			if cap(buffer) < int(size) {
				buffer = make([]byte, size)
			}
			frame := buffer[:size]
			if _, err := io.ReadFull(out, frame); err != nil {
				return
			}
			if len(frame) > 8<<20 && frame[0] != 5 {
				return
			}
			if frame[0] == 5 {
				if len(frame) > (20<<20)+265 {
					return
				}
			} else if frame[0] == 3 {
				if len(frame) > 65536 {
					return
				}
			} else if (frame[0] != 1 && frame[0] != 2) || binary.BigEndian.Uint32(frame[1:]) != sent.Add(1) {
				return
			}
			if !send(websocket.BinaryMessage, frame) {
				return
			}
		}
	}()
	defer func() {
		ws.Close()
		in.Close()
		deadline := time.AfterFunc(1500*time.Millisecond, func() { cmd.Process.Kill() })
		<-complete
		cmd.Wait()
		deadline.Stop()
	}()
	var seen uint32
	start, budget, chunks := time.Now(), 240, 768
	enc := json.NewEncoder(in)
	enc.SetEscapeHTML(false)
	for {
		ws.SetReadDeadline(time.Now().Add(20 * time.Second))
		kind, data, e := ws.ReadMessage()
		if e != nil || kind != websocket.TextMessage || !utf8.Valid(data) || time.Now().Unix() >= expires {
			return
		}
		if time.Since(start) >= time.Second {
			start = time.Now()
			budget, chunks = 240, 768
		}
		var c command
		if json.Unmarshal(data, &c) != nil || (len(data) > 8192 && c.Op != "paste") {
			return
		}
		if c.Op == "paste" {
			chunks--
		} else {
			budget--
		}
		if budget < 0 || chunks < 0 {
			return
		}
		if c.Op == "ping" {
			if !send(websocket.TextMessage, []byte("pong")) {
				return
			}
			continue
		}
		if !c.accepted(seen, sent.Load()) {
			return
		}
		if c.Op == "ack" {
			seen = c.Frame
		}
		if f, ok := in.(interface{ SetWriteDeadline(time.Time) error }); ok {
			f.SetWriteDeadline(time.Now().Add(time.Second))
		}
		if enc.Encode(c) != nil {
			return
		}
	}
}
