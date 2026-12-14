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

func TestServeConnectionsDoesNotReuseReplyPipeAfterControllerDisconnect(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cdp.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	toBrowserR, toBrowserW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	fromBrowserR, fromBrowserW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer toBrowserR.Close()
	defer toBrowserW.Close()
	defer fromBrowserR.Close()
	defer fromBrowserW.Close()
	var active sync.WaitGroup
	done := make(chan struct{})
	go func() {
		serveConnections(listener, uint(os.Geteuid()), toBrowserW, fromBrowserR, io.Discard, &active)
		close(done)
	}()
	first, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := first.Write([]byte("first")); err != nil {
		t.Fatal(err)
	}
	read := make([]byte, 5)
	if _, err := io.ReadFull(toBrowserR, read); err != nil {
		t.Fatal(err)
	}
	_ = first.Close()
	<-done
	if _, err := net.Dial("unix", path); err == nil {
		t.Fatal("listener remained available after controller disconnect")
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

func TestValidateChromiumPolicy(t *testing.T) {
	path := filepath.Join(t.TempDir(), "policy.json")
	writePolicy := func(t *testing.T, value string, mode os.FileMode) {
		t.Helper()
		if err := os.WriteFile(path, []byte(value), mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chown(path, os.Geteuid(), os.Getegid()); err != nil {
			t.Fatal(err)
		}
	}
	valid := `{"DefaultJavaScriptSetting":2,"NetworkPredictionOptions":2}`
	writePolicy(t, valid, 0644)
	if err := validateChromiumPolicy(path, uint32(os.Geteuid())); err != nil {
		t.Fatalf("valid managed policy rejected: %v", err)
	}
	for _, test := range []struct {
		name  string
		value string
		mode  os.FileMode
		uid   uint32
	}{
		{name: "wrong value", value: `{"DefaultJavaScriptSetting":1,"NetworkPredictionOptions":2}`, mode: 0644, uid: uint32(os.Geteuid())},
		{name: "extra policy", value: `{"DefaultJavaScriptSetting":2,"NetworkPredictionOptions":2,"Other":1}`, mode: 0644, uid: uint32(os.Geteuid())},
		{name: "group writable", value: valid, mode: 0664, uid: uint32(os.Geteuid())},
		{name: "wrong owner", value: valid, mode: 0644, uid: uint32(os.Geteuid() + 1)},
	} {
		t.Run(test.name, func(t *testing.T) {
			writePolicy(t, test.value, test.mode)
			if err := validateChromiumPolicy(path, test.uid); err == nil {
				t.Fatal("invalid policy was accepted")
			}
		})
	}
}

func TestValidateChromiumPoliciesRefusesOtherPolicyFiles(t *testing.T) {
	uid := uint32(os.Geteuid())
	valid := `{"DefaultJavaScriptSetting":2,"NetworkPredictionOptions":2}`
	setup := func(t *testing.T) string {
		t.Helper()
		dir := t.TempDir()
		managed := filepath.Join(dir, "managed")
		if err := os.Mkdir(managed, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(managed, "goblin.json"), []byte(valid), 0644); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	if err := validateChromiumPolicies(setup(t), uid); err != nil {
		t.Fatalf("valid policy dirs rejected: %v", err)
	}
	for _, test := range []struct {
		name   string
		mutate func(t *testing.T, dir string)
	}{
		{name: "extra managed file", mutate: func(t *testing.T, dir string) {
			if err := os.WriteFile(filepath.Join(dir, "managed", "allow.json"), []byte(`{"JavaScriptAllowedForUrls":["*"]}`), 0644); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "recommended policy", mutate: func(t *testing.T, dir string) {
			if err := os.Mkdir(filepath.Join(dir, "recommended"), 0755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "recommended", "allow.json"), []byte(`{"JavaScriptAllowedForUrls":["*"]}`), 0644); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "writable managed dir", mutate: func(t *testing.T, dir string) {
			if err := os.Chmod(filepath.Join(dir, "managed"), 0777); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "missing managed dir", mutate: func(t *testing.T, dir string) {
			if err := os.RemoveAll(filepath.Join(dir, "managed")); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := setup(t)
			test.mutate(t, dir)
			if err := validateChromiumPolicies(dir, uid); err == nil {
				t.Fatal("invalid policy dirs were accepted")
			}
		})
	}
}

func TestRequireLoopbackOnly(t *testing.T) {
	header := "Inter-|   Receive\n face |bytes\n"
	if err := requireLoopbackOnly(header + "    lo: 0 0\n"); err != nil {
		t.Fatalf("loopback-only namespace rejected: %v", err)
	}
	for _, body := range []string{
		"    lo: 0 0\n  eth0: 0 0\n",
		"  eth0: 0 0\n",
		"",
	} {
		if err := requireLoopbackOnly(header + body); err == nil {
			t.Fatalf("namespace with interfaces %q was accepted", body)
		}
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
