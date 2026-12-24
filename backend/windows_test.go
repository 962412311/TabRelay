package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Use an isolated watcher and a synthetic stream. Never invoke the installed helper.
func TestMultiClose(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "fake")
	script := `#!/bin/bash
if [[ "$1" == "--watch" ]]; then
  echo '{"windows":[{"id":51,"title":"甲","width":950,"height":660,"panel":"sheet-test","parentWidth":1440,"parentHeight":900,"nameField":[0.05,0.42,0.9,0.2]},{"id":52,"title":"乙","width":850,"height":620}]}'
  read -r action
  [[ "$action" == '{"close":52,"title":"乙"}' ]] || exit 3
  echo '{"windows":[{"id":51,"title":"甲","width":950,"height":660}]}'
  read -r end
elif [[ "$1 $2 $3" == "--stream 42 51" ]]; then
  printf '\000\000\000\006\001\000\000\000\001A'
  while read -r input; do :; done
fi
`
	if err := os.WriteFile(bin, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		var up websocket.Upgrader
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer ws.Close()
		s := server{capture: bin, pid: "42"}
		s.multi(ws, "h264", time.Now().Add(20*time.Second).Unix())
	}))
	defer srv.Close()
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	type notice struct {
		Op      string
		Windows []windowRow
		Stream  uint32
	}
	read := func(op string) notice {
		var msg notice
		if err := ws.ReadJSON(&msg); err != nil || msg.Op != op {
			t.Fatalf("wanted %s, received %s, error %v", op, msg.Op, err)
		}
		return msg
	}
	write := func(m map[string]any) {
		if err := ws.WriteJSON(m); err != nil {
			t.Fatal(err)
		}
	}
	rows := read("windows").Windows
	if len(rows) != 2 || rows[0].Panel != "sheet-test" || rows[0].ParentWidth != 1440 || rows[0].ParentHeight != 900 || len(rows[0].NameField) != 4 || rows[1].ID != 0 || rows[1].Key == "" {
		t.Fatal("invalid catalogue")
	}
	stream := read("stream").Stream
	if kind, _, err := ws.ReadMessage(); err != nil || kind != websocket.BinaryMessage {
		t.Fatal("missing initial frame")
	}
	closeRequest := map[string]any{"op": "close", "key": rows[1].Key, "title": "乙", "stream": stream, "frame": 1, "id": 51}
	write(closeRequest)
	read("closeRejected")
	write(map[string]any{"op": "ack", "stream": stream, "frame": 1})
	write(map[string]any{"op": "close", "key": rows[0].Key, "title": "甲", "stream": stream, "frame": 1, "request": 0})
	read("closeRejected")
	write(map[string]any{"op": "create", "frame": 1, "stream": stream})
	read("created")
	closeRequest["title"] = "旧标题"
	write(closeRequest)
	read("closeRejected")
	closeRequest["title"] = "乙"
	write(closeRequest)
	remaining := read("windows").Windows
	if len(remaining) != 1 || remaining[0].Key != rows[0].Key {
		t.Fatal("wrong window removed")
	}
	write(closeRequest)
	read("closeRejected")
	ws.Close()
	select {
	case <-done:
	case <-time.After(4 * time.Second):
		t.Fatal("helper did not stop")
	}
}
