package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const cookieName = "__Host-windowrelay"
const ttl = 30 * 24 * 60 * 60

type device struct {
	Digest, Account, PublicKey, Origin string
	Expires                            int64
}
type challenge struct {
	Purpose, Key, Origin, IP, Session string
	Until                             time.Time
}
type request struct{ Code, Op, Nonce, PublicKey, Signature string }

func randomHex(n int) string     { b := make([]byte, n); rand.Read(b); return hex.EncodeToString(b) }
func digest(token string) string { d := sha256.Sum256([]byte(token)); return hex.EncodeToString(d[:]) }
func (s *server) authorized(r *http.Request) bool {
	c, e := r.Cookie(cookieName)
	return e == nil && len(c.Value) == 64 && s.client.Expires > time.Now().Unix() &&
		s.client.Account == s.account && subtle.ConstantTimeCompare([]byte(digest(c.Value)), []byte(s.client.Digest)) == 1
}
func storeFile(path string, data []byte) error {
	f, e := os.CreateTemp(filepath.Dir(path), ".wr-*")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	_, e = f.Write(data)
	if e == nil {
		e = f.Sync()
	}
	closeErr := f.Close()
	if e != nil {
		return e
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}
func (s *server) save(d device) bool {
	b, _ := json.Marshal(d)
	if storeFile(s.store, b) != nil {
		return false
	}
	s.client = d
	s.challenges = map[string]challenge{}
	return true
}
func (s *server) issue() {
	s.code = strings.ToUpper(randomHex(6))
	s.until = time.Now().Add(5 * time.Minute)
	s.failures = map[string]int{}
	s.attempts = 0
}
func (s *server) login(w http.ResponseWriter, d device) bool {
	token := randomHex(32)
	d.Digest = digest(token)
	d.Account = s.account
	d.Expires = time.Now().Unix() + ttl
	if !s.save(d) {
		return false
	}
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: token, Secure: true, HttpOnly: true, Path: "/", MaxAge: ttl, SameSite: http.SameSiteStrictMode})
	return true
}
func (s *server) pair(w http.ResponseWriter, ip, code string) bool {
	if s.busy || s.code == "" || !time.Now().Before(s.until) || s.attempts >= 40 || s.failures[ip] >= 7 {
		return false
	}
	candidate := strings.ToUpper(strings.NewReplacer("-", "", " ", "").Replace(strings.TrimSpace(code)))
	if subtle.ConstantTimeCompare([]byte(candidate), []byte(s.code)) != 1 {
		s.failures[ip]++
		s.attempts++
		return false
	}
	if !s.login(w, device{}) {
		return false
	}
	s.code = ""
	s.publish()
	return true
}
func parsePublic(key string) *ecdsa.PublicKey {
	der, e := base64.RawURLEncoding.Strict().DecodeString(key)
	if e != nil || len(der) != 91 {
		return nil
	}
	k, e := x509.ParsePKIXPublicKey(der)
	if e != nil {
		return nil
	}
	p, ok := k.(*ecdsa.PublicKey)
	if !ok || p.Curve != elliptic.P256() {
		return nil
	}
	return p
}
func (s *server) prove(w http.ResponseWriter, origin, ip string, auth bool, in request) (map[string]any, bool) {
	d := s.client
	now := time.Now()
	if d.Digest == "" || d.Account != s.account {
		return nil, false
	}
	for n, c := range s.challenges {
		if !now.Before(c.Until) {
			delete(s.challenges, n)
		}
	}
	if in.Op == "prove" {
		c, ok := s.challenges[in.Nonce]
		delete(s.challenges, in.Nonce)
		if !ok || c.Origin != origin || c.IP != ip || c.Session != d.Digest || auth != (c.Purpose == "enroll") {
			return nil, false
		}
		pub := parsePublic(c.Key)
		sig, err := base64.RawURLEncoding.Strict().DecodeString(in.Signature)
		if pub == nil || err != nil || len(sig) != 64 {
			return nil, false
		}
		msg, _ := json.Marshal([]string{"windowrelay/window/1", origin, c.Purpose, c.Key, in.Nonce})
		sum := sha256.Sum256(msg)
		if !ecdsa.Verify(pub, sum[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
			return nil, false
		}
		if c.Purpose == "enroll" && d.PublicKey == "" {
			d.PublicKey = c.Key
			d.Origin = origin
			return map[string]any{"ok": true}, s.save(d)
		}
		if c.Purpose == "renew" && !s.busy && d.PublicKey == c.Key && d.Origin == origin {
			return map[string]any{"ok": true}, s.login(w, d)
		}
		return nil, false
	}
	if in.Op == "enroll" && auth {
		if d.PublicKey != "" {
			return map[string]any{"ok": true}, d.PublicKey == in.PublicKey && d.Origin == origin
		}
	} else if in.Op != "renew" || auth || s.busy || d.Origin != origin || d.PublicKey != in.PublicKey {
		return nil, false
	}
	if len(s.challenges) >= 32 || parsePublic(in.PublicKey) == nil {
		return nil, false
	}
	nonce := make([]byte, 32)
	rand.Read(nonce)
	n := base64.RawURLEncoding.EncodeToString(nonce)
	s.challenges[n] = challenge{in.Op, in.PublicKey, origin, ip, d.Digest, now.Add(time.Minute)}
	return map[string]any{"nonce": n}, true
}
