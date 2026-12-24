package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"github.com/gorilla/websocket"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type server struct {
	preferredPID string
	preferredID  uint32
	sync.Mutex
	account, store, code              string
	client                            device
	challenges                        map[string]challenge
	until                             time.Time
	failures                          map[string]int
	attempts                          int
	busy, closing                     bool
	fingerprint, capture, pid, window string
	addresses                         []string
	cert                              *tls.Certificate
	cursor                            []byte
	conn                              *websocket.Conn
	streams                           sync.WaitGroup
}

func (s *server) publish() {
	if s.closing {
		return
	}
	urls := []string{}
	for _, addr := range s.addresses {
		if len(s.addresses) > 1 && strings.HasPrefix(addr, "127.0.0.1:") {
			continue
		}
		urls = append(urls, "https://"+addr)
	}
	json.NewEncoder(os.Stdout).Encode(map[string]any{
		"url": urls[0], "urls": urls, "code": s.code, "fingerprint": s.fingerprint,
		"busy": s.busy, "paired": s.client.Digest != "", "expires": s.until.Unix(),
	})
}
func (s *server) control(cmd string) error {
	s.Lock()
	defer s.Unlock()
	switch cmd {
	case "revoke":
		if s.conn != nil {
			s.conn.Close()
		}
		if !s.save(device{}) {
			return errors.New("撤销失败，共享已停止。请检查数据目录权限。")
		}
		s.issue()
	case "pair":
		if !s.busy {
			s.issue()
		}
	case "expire":
		if s.code == "" || time.Now().Before(s.until) {
			return nil
		}
		s.code = ""
	default:
		return nil
	}
	s.publish()
	return nil
}
func (s *server) target(ctx context.Context, multi bool) error {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	number := func(args ...string) string {
		b, e := exec.CommandContext(ctx, s.capture, args...).Output()
		if e != nil {
			return ""
		}
		n, e := strconv.ParseUint(strings.TrimSpace(string(b)), 10, 32)
		if e != nil || (n == 0 && args[0] != "--check-windows") {
			return ""
		}
		return strconv.FormatUint(n, 10)
	}
	s.pid = number("--locate")
	if s.pid == "" {
		return errors.New("请打开「应用程序」里的 ChatGPT.app，保留一个已登录的 Codex 窗口。")
	}
	if multi {
		s.window = number("--check-windows", s.pid)
	} else {
		s.window = number("--check", s.pid)
	}
	if s.window == "" {
		return errors.New("请检查 TabRelay 的辅助功能和录屏权限，确认 Mac 桌面已解锁，再重启 TabRelay。")
	}

	return nil
}
func dataDirectory() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return "", errors.New("找不到当前用户的主目录。")
	}
	// Keep the original path so upgrades reuse the existing browser pairing and TLS identity.
	dir := filepath.Join(home, "Library", "Application Support", "WindowRelay")
	invalid := errors.New("无法使用应用数据目录，请检查所有者和访问权限。")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", invalid
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return "", invalid
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || int(stat.Uid) != os.Getuid() || os.Chmod(dir, 0700) != nil {
		return "", invalid
	}
	return dir, nil
}

func run() error {
	local := len(os.Args) == 2 && os.Args[1] == "--local-only"
	if len(os.Args) > 1 && !local {
		return errors.New("启动参数无效。")
	}
	dir, err := dataDirectory()
	if err != nil {
		return err
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	commands := make(chan string)
	go func() {
		scan := bufio.NewScanner(os.Stdin)
		for scan.Scan() {
			if scan.Text() == "stop" {
				break
			}
			select {
			case commands <- scan.Text():
			case <-ctx.Done():
				return
			}
		}
		cancel()
	}()
	path, err := os.Executable()
	if err != nil {
		return errors.New("找不到应用程序目录。")
	}
	s := &server{store: filepath.Join(dir, "browser.json"), capture: filepath.Join(filepath.Dir(path), "Capture"), challenges: map[string]challenge{}}
	s.cursor, _ = exec.CommandContext(ctx, s.capture, "--cursor").Output()
	a, err := accountStart(ctx)
	if err != nil {
		return unavailable
	}
	defer func() {
		cancel()
		select {
		case <-a.closed:
		case <-time.After(time.Second):
		}
	}()
	s.account, err = a.identity()
	if err != nil {
		return err
	}
	b, _ := os.ReadFile(s.store)
	var saved device
	if json.Unmarshal(b, &saved) == nil && saved.Account == s.account && saved.Digest != "" {
		s.client = saved
	} else {
		if len(b) > 0 && !s.save(device{}) {
			return errors.New("无法清除旧配对，请检查数据目录。")
		}
		s.issue()
	}
	ips := network(local)
	key, fp, err := certificate(dir, ips)
	if err != nil {
		return errors.New("无法创建本机 HTTPS 证书。请检查数据目录权限。")
	}
	s.fingerprint = fp
	s.cert = &key
	listenIP := net.IPv4zero
	port := 8787
	if local {
		port = 0
		listenIP = net.IPv4(127, 0, 0, 1)
	}
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: listenIP, Port: port})
	if err != nil {
		return errors.New("无法监听共享地址，请检查端口 8787 是否已占用。")
	}
	port = listener.Addr().(*net.TCPAddr).Port
	s.addresses = authorities(ips, port)
	h := &http.Server{Handler: s, ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 8 * time.Second, WriteTimeout: 8 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16384}
	failed := make(chan error, 1)
	s.publish()
	go func() {
		failed <- h.Serve(tls.NewListener(listener, &tls.Config{GetCertificate: func(_ *tls.ClientHelloInfo) (*tls.Certificate, error) { s.Lock(); defer s.Unlock(); return s.cert, nil }, MinVersion: tls.VersionTLS13}))
	}()
	defer func() {
		s.Lock()
		s.closing = true
		if s.conn != nil {
			s.conn.Close()
		}
		s.Unlock()
		h.Close()
		s.streams.Wait()
	}()
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-a.closed:
			if ctx.Err() == nil {
				return unavailable
			}
			return nil
		case <-failed:
			return errors.New("共享连接已关闭，请重试。")
		case cmd := <-commands:
			if err := s.control(cmd); err != nil {
				return err
			}
			continue
		case <-ticker.C:
			updated := network(local)
			next := authorities(updated, port)
			if !slices.Equal(next, s.addresses) {
				newCert, newFP, e := certificate(dir, updated)
				if e != nil {
					return errors.New("网络已变化，无法更新证书。请重新开始共享。")
				}
				s.Lock()
				s.addresses = next
				s.cert = &newCert
				s.fingerprint = newFP
				if s.conn != nil && !slices.Contains(next, s.conn.LocalAddr().String()) {
					s.conn.Close()
				}
				s.publish()
				s.Unlock()
			}
			s.control("expire")
		case <-a.changed:
		}
		if current, e := a.identity(); e != nil || current != s.account {
			if ctx.Err() != nil {
				return nil
			}
			if e == nil {
				s.control("revoke")
			}
			return unavailable
		}
	}
}
func main() {
	syscall.Umask(0077)
	if err := run(); err != nil {
		json.NewEncoder(os.Stdout).Encode(map[string]string{"error": err.Error()})
		os.Exit(1)
	}
}
