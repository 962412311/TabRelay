package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Interface addresses are only needed for TLS names and display. The server
// binds one IPv4 wildcard socket and does not classify networks by subnet.
func unicast4(ip net.IP) bool {
	return ip.To4() != nil && !ip.IsUnspecified() && !ip.IsMulticast() && !ip.Equal(net.IPv4bcast)
}

func endpoints(addrs []net.Addr) []net.IP {
	seen := make(map[string]bool)
	var ips []net.IP
	for _, addr := range addrs {
		a, ok := addr.(*net.IPNet)
		if !ok || !unicast4(a.IP) || a.IP.IsLoopback() || seen[a.IP.String()] {
			continue
		}
		seen[a.IP.String()] = true
		ips = append(ips, a.IP.To4())
	}
	slices.SortFunc(ips, func(a, b net.IP) int { return strings.Compare(a.String(), b.String()) })
	return append(ips, net.IPv4(127, 0, 0, 1).To4())
}
func network(local bool) []net.IP {
	if local {
		return endpoints(nil)
	}
	addrs, _ := net.InterfaceAddrs()
	return endpoints(addrs)
}
func authorities(ips []net.IP, port int) []string {
	names := make([]string, 0, len(ips))
	for _, ip := range ips {
		names = append(names, net.JoinHostPort(ip.String(), strconv.Itoa(port)))
	}
	return names
}
func (s *server) accepts(dst string, peer net.IP) bool {
	s.Lock()
	defer s.Unlock()
	if !unicast4(peer) || !slices.Contains(s.addresses, dst) {
		return false
	}
	if strings.HasPrefix(dst, "127.0.0.1:") {
		return peer.Equal(net.IPv4(127, 0, 0, 1))
	}
	return true
}
func covers(cert *x509.Certificate, ips []net.IP) bool {
	if cert == nil || len(cert.IPAddresses) != len(ips) {
		return false
	}
	for _, ip := range ips {
		if cert.VerifyHostname(ip.String()) != nil {
			return false
		}
	}
	return true
}
func certificate(dir string, ips []net.IP) (tls.Certificate, string, error) {
	file := filepath.Join(dir, "server.pem")
	data, _ := os.ReadFile(file)
	cert, err := tls.X509KeyPair(data, data)
	now := time.Now()
	if err != nil || !covers(cert.Leaf, ips) || cert.Leaf.NotAfter.Before(now.Add(24*time.Hour)) || cert.Leaf.NotBefore.After(now) {
		key, e := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if e != nil {
			return cert, "", e
		}
		serial, e := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
		if e != nil {
			return cert, "", e
		}
		info := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "WindowRelay"}, IPAddresses: ips,
			NotBefore: now.Add(-5 * time.Minute), NotAfter: now.Add(365 * 24 * time.Hour),
			KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
		der, e := x509.CreateCertificate(rand.Reader, info, info, &key.PublicKey, key)
		if e != nil {
			return cert, "", e
		}
		secret, e := x509.MarshalECPrivateKey(key)
		if e != nil {
			return cert, "", e
		}
		data = append(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: secret})...)
		cert, err = tls.X509KeyPair(data, data)
		if err != nil {
			return cert, "", err
		}
		if e = storeFile(file, data); e != nil {
			return cert, "", e
		}
	}
	fp := sha256.Sum256(cert.Certificate[0])
	return cert, strings.ToUpper(hex.EncodeToString(fp[:])), nil
}
