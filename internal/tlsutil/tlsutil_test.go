package tlsutil

import (
	"crypto/tls"
	"net"
	"os"
	"runtime"
	"testing"
)

func TestEnsureCAAndServerCertGenerationReuseAndTLSHandshake(t *testing.T) {
	dir := t.TempDir()
	b1, err := EnsureCAAndServerCert(CertOptions{
		Dir:   dir,
		Hosts: []string{"bus.local.test"},
	})
	if err != nil {
		t.Fatalf("EnsureCAAndServerCert: %v", err)
	}
	if b1.Reused {
		t.Fatal("expected fresh cert bundle on first call")
	}
	if len(b1.CAFingerprint) != 64 {
		t.Fatalf("unexpected fingerprint: %q", b1.CAFingerprint)
	}
	if runtime.GOOS != "windows" {
		if st, err := os.Stat(b1.ServerKey); err != nil || (st.Mode().Perm()&0o077) != 0 {
			t.Fatalf("expected private 0600 server key perms, got %v err=%v", st.Mode().Perm(), err)
		}
	}

	// Reuse existing valid certs when SANs match
	b2, err := EnsureCAAndServerCert(CertOptions{
		Dir:   dir,
		Hosts: []string{"bus.local.test"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !b2.Reused || b2.CAFingerprint != b1.CAFingerprint {
		t.Fatalf("expected reuse of matching CA, got reused=%v fp1=%s fp2=%s", b2.Reused, b1.CAFingerprint, b2.CAFingerprint)
	}

	// Expand SAN list -> regenerates automatically
	b3, err := EnsureCAAndServerCert(CertOptions{
		Dir:   dir,
		Hosts: []string{"bus.local.test", "127.0.0.2"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if b3.Reused {
		t.Fatal("expected regeneration when adding new SAN")
	}

	// Real TLS handshake verifying server cert against CA
	srvCfg, err := ServerTLSConfig(b3)
	if err != nil {
		t.Fatal(err)
	}
	cliCfg, err := ClientTLSConfig(b3.CAFile)
	if err != nil {
		t.Fatal(err)
	}
	cliCfg.ServerName = "127.0.0.2"

	ln, err := tls.Listen("tcp", "127.0.0.1:0", srvCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()

	done := make(chan error, 1)
	go func() {
		conn, aErr := ln.Accept()
		if aErr != nil {
			done <- aErr
			return
		}
		defer func() { _ = conn.Close() }()
		done <- conn.(*tls.Conn).Handshake()
	}()

	c, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	tlsConn := tls.Client(c, cliCfg)
	if err := tlsConn.Handshake(); err != nil {
		t.Fatalf("client TLS handshake failed: %v", err)
	}
	_ = tlsConn.Close()
	if sErr := <-done; sErr != nil {
		t.Fatalf("server TLS handshake failed: %v", sErr)
	}
}
