package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDataDirectory(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	dir, err := dataDirectory()
	if err != nil || dir != filepath.Join(home, "Library", "Application Support", "WindowRelay") {
		t.Fatal("first start", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 0 {
		t.Fatal("expected empty first run directory")
	}
	s := &server{store: filepath.Join(dir, "browser.json")}
	if !s.save(device{Digest: "sentinel"}) {
		t.Fatal("could not save pairing")
	}
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if again, err := dataDirectory(); err != nil || again != dir {
		t.Fatal("restart", err)
	}
	if st, err := os.Stat(dir); err != nil || st.Mode().Perm() != 0700 {
		t.Fatal("unsafe permissions")
	}
	if b, err := os.ReadFile(s.store); err != nil || !bytes.Contains(b, []byte("sentinel")) {
		t.Fatal("lost pairing")
	}
	if err := os.Rename(dir, dir+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(dir+".old", dir); err != nil {
		t.Fatal(err)
	}
	if _, err := dataDirectory(); err == nil {
		t.Fatal("accepted symlink")
	}
}

func TestInput(t *testing.T) {
	tests := []struct {
		body string
		ok   bool
	}{
		{`{"op":"text","frame":1,"text":"测试🌿"}`, true},
		{`{"op":"text","frame":1,"text":"x\nz"}`, false},
		{`{"op":"copy","clip":3,"frame":1}`, true},
		{`{"op":"copy","clip":0,"frame":1}`, false},
		{`{"op":"paste","clip":2,"frame":1,"total":3,"offset":0,"key":"text","text":"eHl6"}`, true},
		{`{"op":"paste","clip":2,"frame":1,"total":3,"offset":1,"key":"text","text":"eHl6"}`, false},
		{`{"op":"paste","clip":2,"frame":1,"total":99999999,"offset":0,"key":"image","text":"eHl6"}`, false},
		{`{"op":"paste","clip":2,"frame":1,"total":3,"offset":0,"key":"image","text":"!!!"}`, false},
		{`{"op":"click","frame":1,"x":0,"y":0.99}`, true},
		{`{"op":"move","frame":1,"x":1,"y":0}`, false},
		{`{"op":"drag","frame":1,"x":0,"y":0}`, false},
		{`{"op":"select","frame":1,"x":0,"y":0,"phase":"extend"}`, true},
		{`{"op":"scroll","frame":1,"x":0,"y":0,"dx":0,"dy":2000}`, false},
		{`{"op":"ack","frame":2}`, true},
		{`{"op":"ack","frame":1}`, false},
		{`{"op":"ack","frame":3}`, false},
		{`{"op":"key","key":"ShiftEnter","frame":2}`, false},
		{`{"op":"key","key":"CommandQ","frame":1}`, false},
	}
	for _, tt := range tests {
		var in command
		if json.Unmarshal([]byte(tt.body), &in) != nil || in.accepted(1, 2) != tt.ok {
			t.Error(tt.body)
		}
	}
	for _, key := range []string{"Enter", "ShiftEnter", "SelectAll", "Undo", "Redo"} {
		if !(command{Op: "key", Key: key, Frame: 1}).accepted(1, 2) {
			t.Error(key)
		}
	}
	if (command{Op: "text", Text: strings.Repeat("🌿", 501), Frame: 1}).accepted(1, 2) {
		t.Fatal("UTF-16 limit")
	}
}
func fixture(t *testing.T) *server {
	lan := network(true)
	s := &server{account: "test", store: filepath.Join(t.TempDir(), "client"), addresses: authorities(lan, 8787)}
	s.issue()
	return s
}
func TestHTTP(t *testing.T) {
	s := fixture(t)
	req := func(method, path string, body string) *http.Request {
		r := httptest.NewRequest(method, "https://"+s.addresses[0]+path, strings.NewReader(body))
		dst, _ := net.ResolveTCPAddr("tcp4", s.addresses[0])
		r = r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, dst))
		r.TLS = &tls.ConnectionState{}
		r.Header.Set("X-Lan", "1")
		r.Header.Set("Origin", "https://"+s.addresses[0])
		r.Header.Set("Content-Type", "application/json")
		r.RemoteAddr = "127.0.0.1:53554"
		return r
	}
	call := func(r *http.Request, code int) *http.Response {
		t.Helper()
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != code {
			t.Fatalf("got %d want %d", w.Code, code)
		}
		return w.Result()
	}
	for path := range resources {
		call(req("GET", path, ""), 200)
	}
	call(req("GET", "/", ""), 200)
	for _, path := range []string{"/main.go", "/server.pem", "/browser.json", "/backend/ui/video.js", "/video.js.map"} {
		call(req("GET", path, ""), 404)
	}
	check := func() *http.Request { return req("POST", "/api/video", "{}") }
	for _, field := range []string{"Origin", "X-Lan", "Content-Type"} {
		r := check()
		r.Header.Del(field)
		call(r, 403)
	}
	r := check()
	r.RemoteAddr = "10.0.0.2:12"
	call(r, 403)
	r = check()
	r.Host = "other"
	call(r, 403)
	call(check(), 401)
	call(req("GET", "/api/video/h264", ""), 403)
	attempt := `{"code":"` + s.code + `"}`
	res := call(req("POST", "/api/pair", attempt), 200)
	call(req("POST", "/api/pair", attempt), 403)
	c := res.Cookies()[0]
	if !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteStrictMode {
		t.Fatal("cookie flags")
	}
	contents, _ := os.ReadFile(s.store)
	if bytes.Contains(contents, []byte(c.Value)) {
		t.Fatal("raw cookie persisted")
	}
	r = check()
	r.AddCookie(c)
	call(r, 200)
	s.account = "changed"
	r = check()
	r.AddCookie(c)
	call(r, 401)
	s.account = "test"
	s.control("revoke")
	r = check()
	r.AddCookie(c)
	call(r, 401)
}
func TestPairTTLAndLimits(t *testing.T) {
	s := fixture(t)
	w := httptest.NewRecorder()
	for range 7 {
		s.pair(w, "a", "bad")
	}
	if s.pair(w, "a", s.code) {
		t.Fatal("rate limit")
	}
	s.issue()
	s.until = time.Now().Add(-time.Second)
	if s.pair(w, "a", s.code) {
		t.Fatal("expired code")
	}
	s.issue()
	s.busy = true
	if s.pair(w, "a", s.code) {
		t.Fatal("active session replaced")
	}
}
func TestCertificate(t *testing.T) {
	dir := t.TempDir()
	c, fp, e := certificate(dir, network(true))
	if e != nil || c.Leaf.VerifyHostname("127.0.0.1") != nil || len(fp) != 64 {
		t.Fatal("certificate")
	}
	_, fp2, e := certificate(dir, network(true))
	if e != nil || fp2 != fp {
		t.Fatal("fingerprint drift")
	}
	st, e := os.Stat(filepath.Join(dir, "server.pem"))
	if e != nil || st.Mode().Perm() != 0600 {
		t.Fatal("certificate mode")
	}
}

func TestMultipleNetworks(t *testing.T) {
	var interfaces []net.Addr
	for _, addr := range []string{"192.168.4.20", "172.18.4.44", "100.99.32.18", "203.0.113.5", "169.254.5.6", "203.0.113.5", "::1", "0.0.0.0", "127.0.0.1"} {
		interfaces = append(interfaces, &net.IPNet{IP: net.ParseIP(addr)})
	}
	ips := endpoints(interfaces)
	if len(ips) != 6 || !ips[5].IsLoopback() {
		t.Fatal("missing or duplicate addresses", ips)
	}
	s := &server{addresses: authorities(ips, 8787)}
	for _, client := range []string{"10.9.20.42", "100.64.0.4", "100.127.255.254", "172.31.220.2", "100.63.0.5", "198.51.100.36", "169.254.9.8"} {
		for _, dest := range s.addresses[:5] {
			if !s.accepts(dest, net.ParseIP(client)) {
				t.Error("blocked", dest, client)
			}
		}
		if s.accepts(s.addresses[5], net.ParseIP(client)) {
			t.Fatal("non-loopback to loopback")
		}
	}
	for _, bad := range []string{"0.0.0.0", "255.255.255.255", "224.0.0.1", "::1"} {
		if s.accepts(s.addresses[1], net.ParseIP(bad)) {
			t.Error("unexpected source", bad)
		}
	}
	dir := t.TempDir()
	crt, fp, e := certificate(dir, ips)
	if e != nil || !covers(crt.Leaf, ips) || crt.Leaf.VerifyHostname("0.0.0.0") == nil {
		t.Fatal("SANs")
	}
	updated, newFP, e := certificate(dir, ips[1:])
	if e != nil || newFP == fp || updated.Leaf.VerifyHostname(ips[0].String()) == nil {
		t.Fatal("stale SAN")
	}
}

func TestRightClick(t *testing.T) {
	for _, tc := range []struct {
		body string
		ok   bool
	}{
		{`{"op":"rightClick","frame":1,"x":0,"y":0.8}`, true},
		{`{"op":"rightClick","frame":1,"x":1,"y":0.8}`, false},
		{`{"op":"rightMouseDown","frame":1,"x":0,"y":0}`, false},
		{`{"op":"menu","frame":1,"menu":9,"index":-1}`, true},
		{`{"op":"menu","frame":1,"menu":9,"index":0}`, true},
		{`{"op":"menu","frame":1,"menu":9,"index":48}`, false},
		{`{"op":"menu","frame":1,"index":1}`, false},
	} {
		var cmd command
		if json.Unmarshal([]byte(tc.body), &cmd) != nil || cmd.accepted(1, 1) != tc.ok {
			t.Error(tc.body)
		}
	}
}
