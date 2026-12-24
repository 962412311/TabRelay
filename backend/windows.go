package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"io"
	"os/exec"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
)

type windowRow struct {
	ID           uint32    `json:"id,omitempty"`
	Key          string    `json:"key"`
	Title        string    `json:"title"`
	Width        int       `json:"width"`
	Height       int       `json:"height"`
	Focused      bool      `json:"focused"`
	Panel        string    `json:"panel,omitempty"`
	NameField    []float64 `json:"nameField,omitempty"`
	ParentWidth  int       `json:"parentWidth,omitempty"`
	ParentHeight int       `json:"parentHeight,omitempty"`
}
type catalog struct {
	Windows []windowRow `json:"windows"`
	Created *uint32     `json:"created"`
}
type action struct {
	Title string `json:"title"`
	command
	Stream  uint32 `json:"stream"`
	Request uint32 `json:"request"`
}

// Only one goroutine can write a socket or a capture's stdin. Producers block
// on bounded channels and are cancelled before the next viewer can enter.
type helper struct {
	cmd   *exec.Cmd
	input io.WriteCloser
	done  chan struct{}
	timer *time.Timer
}

func launch(ctx context.Context, path string, consume func(io.Reader), args ...string) *helper {
	cmd := exec.CommandContext(ctx, path, args...)
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return nil
	}
	if cmd.Start() != nil {
		in.Close()
		out.Close()
		return nil
	}
	p := &helper{cmd: cmd, input: in, done: make(chan struct{})}
	go func() {
		consume(out)
		out.Close()
		cmd.Process.Kill()
		cmd.Wait()
		close(p.done)
	}()
	return p
}
func (p *helper) stop() {
	if p == nil || p.timer != nil {
		return
	}
	p.input.Close()
	p.timer = time.AfterFunc(950*time.Millisecond, func() { p.cmd.Process.Kill() })
}
func (p *helper) wait() {
	if p == nil {
		return
	}
	p.stop()
	<-p.done
	p.timer.Stop()
}
func (p *helper) write(v command) bool {
	if f, ok := p.input.(interface{ SetWriteDeadline(time.Time) error }); ok {
		f.SetWriteDeadline(time.Now().Add(time.Second))
	}
	return json.NewEncoder(p.input).Encode(v) == nil
}

func (s *server) multi(ws *websocket.Conn, codec string, expires int64) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	actions := make(chan action, 16)
	go func() {
		defer close(actions)
		for {
			ws.SetReadDeadline(time.Now().Add(20 * time.Second))
			kind, b, err := ws.ReadMessage()
			var a action
			if err != nil || kind != websocket.TextMessage || !utf8.Valid(b) || json.Unmarshal(b, &a) != nil || (len(b) > 8192 && a.Op != "paste") {
				return
			}
			select {
			case actions <- a:
			case <-ctx.Done():
				return
			}
		}
	}()
	updates := make(chan catalog)
	watcher := launch(ctx, s.capture, func(out io.Reader) {
		scanner := bufio.NewScanner(out)
		scanner.Buffer(make([]byte, 4096), 256<<10)
		for scanner.Scan() {
			var update catalog
			if json.Unmarshal(scanner.Bytes(), &update) != nil {
				return
			}
			select {
			case updates <- update:
			case <-ctx.Done():
				return
			}
		}
	}, "--watch", s.pid)
	if watcher == nil {
		return
	}
	var proc *helper
	var frames chan []byte
	var stopped <-chan struct{}
	var stopRead context.CancelFunc
	defer func() {
		cancel()
		ws.Close()
		if stopRead != nil {
			stopRead()
		}
		proc.wait()
		watcher.wait()
	}()
	send := func(v any) bool {
		ws.SetWriteDeadline(time.Now().Add(4 * time.Second))
		return ws.WriteJSON(v) == nil
	}
	keys := map[uint32]string{}
	var ids map[string]uint32
	var titles map[string]string
	var panels map[string]bool
	var active, pending string
	var stream, request, seen, sent uint32
	var waiting, cooldown, closeAfter time.Time
	var creating map[uint32]string
	var issued uint32
	drain := func() {
		if proc == nil {
			return
		}
		proc.stop()
		stopRead()
		frames = nil
	}
	start := func(key string) bool {
		id := ids[key]
		if id == 0 {
			return send(map[string]any{"op": "idle", "request": request})
		}
		stream++
		active = key
		s.preferredPID, s.preferredID = s.pid, id
		seen, sent = 0, 0
		waiting = time.Time{}
		queue := make(chan []byte)
		readCtx, stop := context.WithCancel(ctx)
		stopRead = stop
		frames = queue
		proc = launch(ctx, s.capture, func(out io.Reader) {
			var header [4]byte
			for {
				if _, err := io.ReadFull(out, header[:]); err != nil {
					return
				}
				n := binary.BigEndian.Uint32(header[:])
				if n < 6 || n > (20<<20)+265 {
					return
				}
				packet := make([]byte, n)
				if _, err := io.ReadFull(out, packet); err != nil {
					return
				}
				select {
				case queue <- packet:
				case <-readCtx.Done():
					// Let the old process clean up held gestures before it exits.
					io.Copy(io.Discard, out)
					return
				}
			}
		}, "--stream", s.pid, strconv.FormatUint(uint64(id), 10), codec)
		if proc == nil {
			return false
		}
		stopped = proc.done
		return send(map[string]any{"op": "stream", "key": key, "request": request, "stream": stream})
	}
	clock := time.NewTicker(500 * time.Millisecond)
	defer clock.Stop()
	begin, budget, chunks := time.Now(), 240, 768
	for time.Now().Unix() < expires {
		select {
		case <-watcher.done:
			return
		case <-clock.C:
			if !waiting.IsZero() && time.Since(waiting) > 15*time.Second {
				return
			}
		case update := <-updates:
			initial := ids == nil
			ids = make(map[string]uint32)
			titles = make(map[string]string)
			panels = make(map[string]bool)
			next := make(map[uint32]string)
			var first string
			for i := range update.Windows {
				w := &update.Windows[i]
				id := w.ID
				if id == 0 || next[id] != "" || w.Width <= 0 || w.Height <= 0 {
					return
				}
				key := keys[id]
				if key == "" {
					key = rand.Text()
				}
				ids[key], next[id] = id, key
				titles[key] = w.Title
				if w.Panel != "" {
					panels[key] = true
				}
				w.ID, w.Key = 0, key
				if first == "" || w.Focused {
					first = key
				}
			}
			keys = next
			if !send(map[string]any{"op": "windows", "windows": update.Windows}) {
				return
			}
			if initial {
				if s.preferredPID == s.pid && s.preferredID != 0 {
					first = keys[s.preferredID]
				}
				if !start(first) {
					return
				}
			} else if proc != nil && ids[active] == 0 {
				drain()
			}
			if update.Created != nil && creating != nil {
				id := *update.Created
				if request == issued {
					key := keys[id]
					if creating[id] != "" {
						key = ""
					}
					if !send(map[string]any{"op": "created", "key": key, "request": issued}) {
						return
					}
				}
				creating = nil
			}
		case <-stopped:
			stopRead()
			proc.wait()
			proc, frames, stopped = nil, nil, nil
			waiting = time.Time{}
			key := pending
			pending, active = "", ""
			if !start(key) {
				return
			}
		case frame := <-frames:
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
			} else {
				if (frame[0] != 1 && frame[0] != 2) || (sent == 0 && frame[0] != 1) || binary.BigEndian.Uint32(frame[1:]) != sent+1 {
					return
				}
				sent++
				if waiting.IsZero() {
					waiting = time.Now()
				}
			}
			ws.SetWriteDeadline(time.Now().Add(4 * time.Second))
			if ws.WriteMessage(websocket.BinaryMessage, frame) != nil {
				return
			}
		case a, ok := <-actions:
			if !ok {
				return
			}
			if time.Since(begin) >= time.Second {
				begin, budget, chunks = time.Now(), 240, 768
			}
			if a.Op == "paste" {
				chunks--
			} else {
				budget--
			}
			if budget < 0 || chunks < 0 {
				return
			}
			switch a.Op {
			case "ping":
				ws.SetWriteDeadline(time.Now().Add(4 * time.Second))
				if ws.WriteMessage(websocket.TextMessage, []byte("pong")) != nil {
					return
				}
			case "switch":
				if ids == nil || a.Request == 0 || a.Request != request+1 || len(a.Key) > 64 {
					return
				}
				request = a.Request
				if proc == nil {
					if !start(a.Key) {
						return
					}
				} else {
					pending = a.Key
					drain()
				}
			case "close":
				id := ids[a.Key]
				if id == 0 || panels[a.Key] || titles[a.Key] != a.Title || frames == nil || a.Stream != stream ||
					a.Frame != seen || seen == 0 || a.Request != request || creating != nil || time.Now().Before(closeAfter) {
					if !send(map[string]any{"op": "closeRejected", "key": a.Key, "request": request}) {
						return
					}
					continue
				}
				closeAfter = time.Now().Add(time.Second)
				if err := json.NewEncoder(watcher.input).Encode(map[string]any{"close": id, "title": titles[a.Key]}); err != nil {
					return
				}
			case "create":
				allowed := (proc == nil && a.Frame == 0 && a.Stream == 0) || (frames != nil && a.Stream == stream && seen > 0 && a.Frame == seen)
				if ids == nil || len(panels) > 0 || !allowed || creating != nil || time.Now().Before(cooldown) {
					if !send(map[string]any{"op": "created", "key": nil, "request": request}) {
						return
					}
					continue
				}
				issued, creating, cooldown = request, keys, time.Now().Add(2*time.Second)
				if _, err := io.WriteString(watcher.input, "create\n"); err != nil {
					return
				}
			default:
				if frames == nil || a.Stream != stream {
					continue
				}
				if !a.accepted(seen, sent) {
					return
				}
				if a.Op == "ack" {
					seen = a.Frame
					if seen == sent {
						waiting = time.Time{}
					} else {
						waiting = time.Now()
					}
				}
				if !proc.write(a.command) {
					return
				}
			}
		}
	}
}
