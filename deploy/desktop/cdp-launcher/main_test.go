package main

import (
	"bytes"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestEnsureSocketDirRejectsLooseMode(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "sock")
	if err := os.Mkdir(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := ensureSocketDir(dir, uint32(os.Geteuid()), uint32(os.Getegid())); err == nil {
		t.Fatal("expected loose mode to be rejected")
	}
}

func TestEnsureSocketDirRejectsWrongOwner(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("changing test directory owner requires root")
	}
	dir := filepath.Join(t.TempDir(), "sock")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(dir, 1, 1); err != nil {
		t.Fatal(err)
	}
	if err := ensureSocketDir(dir, 0, 0); err == nil {
		t.Fatal("expected wrong owner to be rejected")
	}
}

func TestRelayPassesBytesBothWays(t *testing.T) {
	server, client := net.Pipe()
	toReader, toWriter, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	fromReader, fromWriter, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		relay(server, toWriter, fromReader)
		close(done)
	}()

	outbound := []byte{0, 1, 2, 255}
	go func() {
		_, _ = client.Write(outbound)
	}()
	gotOutbound := make([]byte, len(outbound))
	if _, err := io.ReadFull(toReader, gotOutbound); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotOutbound, outbound) {
		t.Fatalf("outbound = %v, want %v", gotOutbound, outbound)
	}

	inbound := []byte{9, 8, 7, 0}
	go func() { _, _ = fromWriter.Write(inbound) }()
	gotInbound := make([]byte, len(inbound))
	if _, err := io.ReadFull(client, gotInbound); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotInbound, inbound) {
		t.Fatalf("inbound = %v, want %v", gotInbound, inbound)
	}
	_ = client.Close()
	<-done
	_ = toReader.Close()
	_ = fromWriter.Close()
}

func TestPeerWithWrongUIDIsClosedAndLogged(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "cdp.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	toReader, toWriter, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer toReader.Close()
	defer toWriter.Close()
	fromReader, fromWriter, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer fromReader.Close()
	defer fromWriter.Close()
	var log bytes.Buffer
	var active sync.WaitGroup
	done := make(chan struct{})
	go func() {
		serveConnections(listener, uint(os.Geteuid()+1), toWriter, fromReader, &log, &active)
		close(done)
	}()
	conn, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	one := []byte{0}
	if _, err := conn.Read(one); err == nil {
		t.Fatal("wrong-uid peer remained connected")
	}
	_ = conn.Close()
	_ = listener.Close()
	<-done
	if !strings.Contains(log.String(), "rejected CDP peer uid=") || !strings.Contains(log.String(), "pid=") {
		t.Fatalf("rejection log = %q", log.String())
	}
}
