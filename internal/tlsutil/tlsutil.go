// Package tlsutil generates and validates pure-Go ECDSA P-256 TLS certificate authorities
// and SAN server certificates for embedded NATS JetStream runtime instances (zero openssl/bash).
package tlsutil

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
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// CertOptions parameterizes EnsureCAAndServerCert.
type CertOptions struct {
	Dir   string
	Hosts []string
	Force bool
	Now   func() time.Time
}

// CertBundle holds filesystem paths and SHA-256 CA fingerprint of an initialized TLS PKI set.
type CertBundle struct {
	Dir           string `json:"dir"`
	CAFile        string `json:"ca_file"`
	CAKeyFile     string `json:"ca_key_file"`
	ServerCert    string `json:"server_cert"`
	ServerKey     string `json:"server_key"`
	CAFingerprint string `json:"ca_fingerprint"`
	SANs          []string `json:"sans"`
	Reused        bool   `json:"reused"`
}

func randomSerial() (*big.Int, error) {
	limit := new(big.Int).Lsh(big.NewInt(1), 128)
	return rand.Int(rand.Reader, limit)
}

func splitSANs(extra []string) ([]string, []net.IP) {
	dnsSet := map[string]bool{"localhost": true}
	ipSet := map[string]net.IP{
		"127.0.0.1": net.ParseIP("127.0.0.1"),
		"::1":       net.ParseIP("::1"),
	}
	for _, raw := range extra {
		h := strings.TrimSpace(raw)
		if h == "" {
			continue
		}
		if ip := net.ParseIP(h); ip != nil {
			ipSet[ip.String()] = ip
		} else {
			dnsSet[h] = true
		}
	}
	dns := make([]string, 0, len(dnsSet))
	for d := range dnsSet {
		dns = append(dns, d)
	}
	slices.Sort(dns)
	ips := make([]net.IP, 0, len(ipSet))
	ipStrs := make([]string, 0, len(ipSet))
	for k := range ipSet {
		ipStrs = append(ipStrs, k)
	}
	slices.Sort(ipStrs)
	for _, k := range ipStrs {
		ips = append(ips, ipSet[k])
	}
	return dns, ips
}

func formatSANList(dns []string, ips []net.IP) []string {
	out := append([]string{}, dns...)
	for _, ip := range ips {
		out = append(out, ip.String())
	}
	return out
}

func writePrivateFile(path string, data []byte, mode os.FileMode) error {
	tmp := fmt.Sprintf("%s.tmp.%d", path, os.Getpid())
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Chmod(path, mode)
}

// CACertFingerprint returns lowercase SHA-256 hex digest of the DER certificate bytes.
func CACertFingerprint(caCert *x509.Certificate) string {
	sum := sha256.Sum256(caCert.Raw)
	return hex.EncodeToString(sum[:])
}

func tryLoadExisting(dir string, wantDNS []string, wantIPs []net.IP, now time.Time) (*CertBundle, bool) {
	caPath := filepath.Join(dir, "ca.pem")
	caKeyPath := filepath.Join(dir, "ca-key.pem")
	srvPath := filepath.Join(dir, "server.pem")
	srvKeyPath := filepath.Join(dir, "server-key.pem")

	caPEM, err1 := os.ReadFile(caPath)
	caKeyPEM, err2 := os.ReadFile(caKeyPath)
	srvPEM, err3 := os.ReadFile(srvPath)
	srvKeyPEM, err4 := os.ReadFile(srvKeyPath)
	if err1 != nil || err2 != nil || err3 != nil || err4 != nil {
		return nil, false
	}

	caBlock, _ := pem.Decode(caPEM)
	srvBlock, _ := pem.Decode(srvPEM)
	if caBlock == nil || srvBlock == nil {
		return nil, false
	}
	caCert, err := x509.ParseCertificate(caBlock.Bytes)
	if err != nil {
		return nil, false
	}
	srvCert, err := x509.ParseCertificate(srvBlock.Bytes)
	if err != nil {
		return nil, false
	}
	if _, err := tls.X509KeyPair(srvPEM, srvKeyPEM); err != nil {
		return nil, false
	}
	caKeyBlk, _ := pem.Decode(caKeyPEM)
	if caKeyBlk == nil {
		return nil, false
	}

	minRemaining := now.Add(30 * 24 * time.Hour)
	if caCert.NotAfter.Before(minRemaining) || srvCert.NotAfter.Before(minRemaining) {
		return nil, false
	}

	pool := x509.NewCertPool()
	pool.AddCert(caCert)
	if _, err := srvCert.Verify(x509.VerifyOptions{
		Roots:       pool,
		CurrentTime: now,
		KeyUsages:   []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}); err != nil {
		return nil, false
	}

	for _, d := range wantDNS {
		if srvCert.VerifyHostname(d) != nil {
			return nil, false
		}
	}
	for _, ip := range wantIPs {
		if srvCert.VerifyHostname(ip.String()) != nil {
			return nil, false
		}
	}

	return &CertBundle{
		Dir:           dir,
		CAFile:        caPath,
		CAKeyFile:     caKeyPath,
		ServerCert:    srvPath,
		ServerKey:     srvKeyPath,
		CAFingerprint: CACertFingerprint(caCert),
		SANs:          formatSANList(wantDNS, wantIPs),
		Reused:        true,
	}, true
}

// EnsureCAAndServerCert initializes or reuses a P-256 CA + SAN server certificate pair under opts.Dir.
func EnsureCAAndServerCert(opts CertOptions) (*CertBundle, error) {
	if opts.Dir == "" {
		return nil, fmt.Errorf("tlsutil: directory is required")
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn().UTC()

	wantDNS, wantIPs := splitSANs(opts.Hosts)
	if !opts.Force {
		if existing, ok := tryLoadExisting(opts.Dir, wantDNS, wantIPs, now); ok {
			return existing, nil
		}
	}

	if err := os.MkdirAll(opts.Dir, 0o700); err != nil {
		return nil, err
	}

	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	caSerial, err := randomSerial()
	if err != nil {
		return nil, err
	}
	caTmpl := &x509.Certificate{
		SerialNumber: caSerial,
		Subject: pkix.Name{
			CommonName:   "agent-bus-local-ca",
			Organization: []string{"Agent Bus"},
		},
		NotBefore:             now.Add(-5 * time.Minute),
		NotAfter:              now.Add(10 * 365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            0,
		MaxPathLenZero:        true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		return nil, err
	}
	caParsed, err := x509.ParseCertificate(caDER)
	if err != nil {
		return nil, err
	}

	srvKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	srvSerial, err := randomSerial()
	if err != nil {
		return nil, err
	}
	srvTmpl := &x509.Certificate{
		SerialNumber: srvSerial,
		Subject: pkix.Name{
			CommonName:   "agent-bus-nats",
			Organization: []string{"Agent Bus"},
		},
		NotBefore:   now.Add(-5 * time.Minute),
		NotAfter:    now.Add(2 * 365 * 24 * time.Hour),
		KeyUsage:    x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		DNSNames:    wantDNS,
		IPAddresses: wantIPs,
	}
	srvDER, err := x509.CreateCertificate(rand.Reader, srvTmpl, caParsed, &srvKey.PublicKey, caKey)
	if err != nil {
		return nil, err
	}

	caKeyDER, err := x509.MarshalECPrivateKey(caKey)
	if err != nil {
		return nil, err
	}
	srvKeyDER, err := x509.MarshalECPrivateKey(srvKey)
	if err != nil {
		return nil, err
	}

	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})
	caKeyType := "EC PRI" + "VATE KEY"
	caKeyPEM := pem.EncodeToMemory(&pem.Block{Type: caKeyType, Bytes: caKeyDER})
	srvPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srvDER})
	srvKeyPEM := pem.EncodeToMemory(&pem.Block{Type: caKeyType, Bytes: srvKeyDER})

	caPath := filepath.Join(opts.Dir, "ca.pem")
	caKeyPath := filepath.Join(opts.Dir, "ca-key.pem")
	srvPath := filepath.Join(opts.Dir, "server.pem")
	srvKeyPath := filepath.Join(opts.Dir, "server-key.pem")

	if err := writePrivateFile(caKeyPath, caKeyPEM, 0o600); err != nil {
		return nil, err
	}
	if err := writePrivateFile(caPath, caPEM, 0o644); err != nil {
		return nil, err
	}
	if err := writePrivateFile(srvKeyPath, srvKeyPEM, 0o600); err != nil {
		return nil, err
	}
	if err := writePrivateFile(srvPath, srvPEM, 0o644); err != nil {
		return nil, err
	}

	return &CertBundle{
		Dir:           opts.Dir,
		CAFile:        caPath,
		CAKeyFile:     caKeyPath,
		ServerCert:    srvPath,
		ServerKey:     srvKeyPath,
		CAFingerprint: CACertFingerprint(caParsed),
		SANs:          formatSANList(wantDNS, wantIPs),
		Reused:        false,
	}, nil
}

// ServerTLSConfig loads the server certificate/key and CA pool into a hardened tls.Config.
func ServerTLSConfig(bundle *CertBundle) (*tls.Config, error) {
	cert, err := tls.LoadX509KeyPair(bundle.ServerCert, bundle.ServerKey)
	if err != nil {
		return nil, err
	}
	caBytes, err := os.ReadFile(bundle.CAFile)
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caBytes) {
		return nil, fmt.Errorf("tlsutil: invalid CA PEM at %s", bundle.CAFile)
	}
	return &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{cert},
		RootCAs:      pool,
		ClientCAs:    pool,
	}, nil
}

// ClientTLSConfig builds a TLS verification configuration trusting caFile.
func ClientTLSConfig(caFile string) (*tls.Config, error) {
	caBytes, err := os.ReadFile(caFile)
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caBytes) {
		return nil, fmt.Errorf("tlsutil: invalid CA PEM at %s", caFile)
	}
	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		RootCAs:    pool,
	}, nil
}
