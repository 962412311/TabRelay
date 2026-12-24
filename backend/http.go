package main

import (
	"embed"
	"encoding/json"
	"io"
	"mime"
	"net"
	"net/http"
	"strings"
)

//go:embed ui/*
var ui embed.FS
var resources = map[string]string{
	"/video.html": "text/html; charset=utf-8", "/mark.svg": "image/svg+xml", "/video.css": "text/css",
	"/mac-cursor.css": "text/css", "/app.webmanifest": "application/manifest+json",
	"/device.js": "text/javascript", "/video.js": "text/javascript", "/hevc.js": "text/javascript",
}

func deny(w http.ResponseWriter) { w.WriteHeader(http.StatusForbidden) }
func respond(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(data)
}
func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	peer := net.ParseIP(ip)
	dst, ok := r.Context().Value(http.LocalAddrContextKey).(net.Addr)
	if err != nil || !ok || r.TLS == nil || r.Host != dst.String() || !s.accepts(dst.String(), peer) || r.URL.RawQuery != "" {
		deny(w)
		return
	}
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'self'; manifest-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self' wss://"+r.Host+"; form-action 'self'")
	origin := "https://" + r.Host
	path := r.URL.Path
	if r.Method == "GET" {
		if path == "/api/video/h264" || path == "/api/video/h265" || path == "/api/video/multi/h264" || path == "/api/video/multi/h265" {
			if r.Header.Get("Origin") != origin {
				deny(w)
				return
			}
			s.stream(w, r, strings.TrimPrefix(path, "/api/video/"))
			return
		}
		if path == "/" || path == "/index.html" {
			path = "/video.html"
		}
		typ, ok := resources[path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		h.Set("Content-Type", typ)
		if path == "/mac-cursor.css" {
			w.Write(s.cursor)
			return
		}
		asset, e := ui.ReadFile("ui" + path)
		if e != nil {
			http.NotFound(w, r)
			return
		}
		w.Write(asset)
		return
	}
	typ, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if r.Method != "POST" || r.Header.Get("X-Lan") != "1" || r.Header.Get("Origin") != origin || typ != "application/json" {
		deny(w)
		return
	}
	var in request
	b, e := io.ReadAll(http.MaxBytesReader(w, r.Body, 4096))
	if e != nil || json.Unmarshal(b, &in) != nil {
		deny(w)
		return
	}
	s.Lock()
	defer s.Unlock()
	if s.closing {
		deny(w)
		return
	}
	auth := s.authorized(r)
	switch path {
	case "/api/pair":
		if !s.pair(w, ip, in.Code) {
			respond(w, 403, map[string]string{"error": "配对码无效、已过期或已有设备连接。请在 Mac 上重新生成。"})
			return
		}
		respond(w, 200, map[string]bool{"ok": true})
	case "/api/device":
		reply, ok := s.prove(w, origin, ip, auth, in)
		if !ok {
			deny(w)
			return
		}
		respond(w, 200, reply)
	case "/api/video":
		if !auth {
			respond(w, 401, map[string]bool{"enabled": false})
			return
		}
		respond(w, 200, map[string]bool{"enabled": true, "busy": s.busy, "textControls": true, "rightClick": true})
	default:
		http.NotFound(w, r)
	}
}
