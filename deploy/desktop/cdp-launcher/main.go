package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const chromiumPoliciesDir = "/etc/chromium/policies"
const chromiumPolicyName = "goblin.json"

type options struct {
	socketDir string
	allowUID  uint
	browser   string
	current   bool
	headless  bool
}

func main() {
	var o options
	flag.StringVar(&o.socketDir, "socket-dir", "/run/goblin-cdp", "")
	flag.UintVar(&o.allowUID, "allow-uid", 0, "")
	flag.StringVar(&o.browser, "browser", "chromium", "")
	flag.BoolVar(&o.current, "run-as-current-user", false, "")
	flag.BoolVar(&o.headless, "headless", false, "")
	flag.Parse()
	if err := run(o); err != nil {
		fmt.Fprintln(os.Stderr, "goblin-cdp-launcher:", err)
		os.Exit(1)
	}
}

func ensureSocketDir(path string, owner, group uint32) error {
	if err := os.Mkdir(path, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return fmt.Errorf("create socket directory: %w", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("stat socket directory: %w", err)
	}
	if !info.IsDir() {
		return errors.New("socket path is not a directory")
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != owner || st.Gid != group || info.Mode().Perm()&0077 != 0 {
		return fmt.Errorf("socket directory must be owned by uid %d and gid %d and have mode 0700 or stricter", owner, group)
	}
	if err := os.Chmod(path, 0700); err != nil {
		return fmt.Errorf("set socket directory mode: %w", err)
	}
	return nil
}

func run(o options) error {
	if o.current {
		netDev, err := os.ReadFile("/proc/self/net/dev")
		if err != nil {
			return fmt.Errorf("read network interfaces: %w", err)
		}
		if err := requireLoopbackOnly(string(netDev)); err != nil {
			return err
		}
	}
	if err := validateChromiumPolicies(chromiumPoliciesDir, 0); err != nil {
		return fmt.Errorf("verify managed Chromium policy: %w", err)
	}
	ownerUID := uint32(0)
	ownerGID := uint32(0)
	if o.current {
		ownerUID = uint32(os.Geteuid())
		ownerGID = uint32(os.Getegid())
	}
	if err := ensureSocketDir(o.socketDir, ownerUID, ownerGID); err != nil {
		return err
	}
	socketPath := filepath.Join(o.socketDir, "cdp.sock")
	listener, err := net.Listen("unix", socketPath)
	if err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	defer listener.Close()
	if err := os.Chmod(socketPath, 0600); err != nil {
		return err
	}
	defer os.Remove(socketPath)
	if !o.current {
		if err := waitForSocket("/tmp/.X11-unix/X99", 30*time.Second); err != nil {
			return fmt.Errorf("Xvfb socket did not appear: %w", err)
		}
		if err := waitForSocket("/run/desk/bus", 30*time.Second); err != nil {
			return fmt.Errorf("DBus socket did not appear: %w", err)
		}
	}
	cmdPipeR, cmdPipeW, err := os.Pipe()
	if err != nil {
		return err
	}
	replyPipeR, replyPipeW, err := os.Pipe()
	if err != nil {
		return err
	}
	defer cmdPipeR.Close()
	defer replyPipeR.Close()
	defer replyPipeW.Close()
	profile := "/home/desk/.config/chromium"
	if o.headless {
		profile = filepath.Join(o.socketDir, "profile")
	}
	args := []string{
		"--remote-debugging-pipe",
		"--force-renderer-accessibility",
		"--user-data-dir=" + profile,
		"--disable-background-networking",
		"--disable-component-update",
		"--disable-extensions",
		"--disable-component-extensions-with-background-pages",
		"--dns-prefetch-disable",
		"--disable-preconnect",
		"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
		"--no-first-run",
		"--no-default-browser-check",
		"--no-startup-window",
	}
	if o.headless {
		args = append(args, "--headless=new")
	}
	browser := exec.Command(o.browser, args...)
	browser.ExtraFiles = []*os.File{cmdPipeR, replyPipeW}
	if o.current {
		browser.Env = os.Environ()
	} else {
		browser.Env = []string{
			"HOME=/home/desk",
			"DISPLAY=:99",
			"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/desk/bus",
			"XDG_RUNTIME_DIR=/home/desk/.runtime",
			"PATH=/usr/local/bin:/usr/bin:/bin",
		}
		browser.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1000, Gid: 1000, NoSetGroups: true}}
	}
	if err := browser.Start(); err != nil {
		return fmt.Errorf("start Chromium: %w", err)
	}
	_ = cmdPipeR.Close()
	_ = replyPipeW.Close()

	done := make(chan error, 1)
	go func() { done <- browser.Wait() }()
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(signals)

	proxy := newCDPProxy(cmdPipeW, os.Stderr)
	browserRepliesDone := make(chan error, 1)
	go func() { browserRepliesDone <- proxy.readBrowserReplies(replyPipeR) }()
	connectionsDone := make(chan error, 1)
	go func() {
		connectionsDone <- serveConnections(listener, o.allowUID, proxy, os.Stderr)
	}()
	select {
	case err := <-done:
		_ = listener.Close()
		proxy.closeCurrent()
		<-connectionsDone
		_ = os.Remove(socketPath)
		if err == nil {
			return errors.New("Chromium exited successfully")
		}
		return fmt.Errorf("Chromium exited: %w", err)
	case err := <-browserRepliesDone:
		_ = listener.Close()
		proxy.closeCurrent()
		_ = browser.Process.Signal(syscall.SIGTERM)
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = browser.Process.Kill()
			<-done
		}
		<-connectionsDone
		_ = os.Remove(socketPath)
		return fmt.Errorf("Chromium reply pipe failed: %w", err)
	case err := <-connectionsDone:
		proxy.closeCurrent()
		_ = browser.Process.Signal(syscall.SIGTERM)
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = browser.Process.Kill()
			<-done
		}
		_ = os.Remove(socketPath)
		return fmt.Errorf("CDP controller listener stopped: %w", err)
	case <-signals:
		_ = listener.Close()
		proxy.closeCurrent()
		_ = browser.Process.Signal(syscall.SIGTERM)
		var err error
		select {
		case err = <-done:
		case <-time.After(5 * time.Second):
			_ = browser.Process.Kill()
			err = <-done
		}
		<-connectionsDone
		_ = os.Remove(socketPath)
		return fmt.Errorf("stopped: %w", err)
	}
}

func validateChromiumPolicies(dir string, expectedUID uint32) error {
	managed := filepath.Join(dir, "managed")
	if err := validatePolicyDir(managed, expectedUID); err != nil {
		return err
	}
	entries, err := os.ReadDir(managed)
	if err != nil {
		return fmt.Errorf("read managed policy dir: %w", err)
	}
	if len(entries) != 1 || entries[0].Name() != chromiumPolicyName {
		return errors.New("managed policy dir must contain only " + chromiumPolicyName)
	}
	recommended, err := os.ReadDir(filepath.Join(dir, "recommended"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("read recommended policy dir: %w", err)
	}
	if len(recommended) != 0 {
		return errors.New("recommended policy dir must be empty")
	}
	return validateChromiumPolicy(filepath.Join(managed, chromiumPolicyName), expectedUID)
}

func requireLoopbackOnly(netDev string) error {
	lines := strings.Split(netDev, "\n")
	var names []string
	for index, line := range lines {
		if index < 2 {
			continue
		}
		name, _, found := strings.Cut(line, ":")
		name = strings.TrimSpace(name)
		if found && name != "" {
			names = append(names, name)
		}
	}
	if len(names) != 1 || names[0] != "lo" {
		return fmt.Errorf("refusing to run as the current user outside a loopback-only network namespace (interfaces: %s)", strings.Join(names, ", "))
	}
	return nil
}

func validatePolicyDir(path string, expectedUID uint32) error {
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("stat managed policy dir: %w", err)
	}
	if !info.IsDir() {
		return errors.New("managed policy dir is not a directory")
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != expectedUID {
		return fmt.Errorf("managed policy dir must be owned by uid %d", expectedUID)
	}
	if info.Mode().Perm()&0022 != 0 {
		return errors.New("managed policy dir must not be group- or world-writable")
	}
	return nil
}

func validateChromiumPolicy(path string, expectedUID uint32) error {
	file, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("open policy file: %w", err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return fmt.Errorf("stat policy file: %w", err)
	}
	if !info.Mode().IsRegular() {
		return errors.New("policy file is not regular")
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != expectedUID {
		return fmt.Errorf("policy file must be owned by uid %d", expectedUID)
	}
	if info.Mode().Perm()&0022 != 0 {
		return errors.New("policy file must not be group- or world-writable")
	}
	var values map[string]json.RawMessage
	decoder := json.NewDecoder(file)
	if err := decoder.Decode(&values); err != nil {
		return fmt.Errorf("decode policy file: %w", err)
	}
	if decoder.Decode(new(json.RawMessage)) != io.EOF {
		return errors.New("policy file has trailing data")
	}
	if len(values) != 2 {
		return errors.New("policy file must contain exactly the required policies")
	}
	for name, raw := range values {
		if name != "DefaultJavaScriptSetting" && name != "NetworkPredictionOptions" {
			return errors.New("policy file contains an unexpected policy")
		}
		var value int
		if err := json.Unmarshal(raw, &value); err != nil || value != 2 {
			return fmt.Errorf("policy %s must have value 2", name)
		}
	}
	if _, ok := values["DefaultJavaScriptSetting"]; !ok {
		return errors.New("policy file is missing DefaultJavaScriptSetting")
	}
	if _, ok := values["NetworkPredictionOptions"]; !ok {
		return errors.New("policy file is missing NetworkPredictionOptions")
	}
	return nil
}

func serveConnections(listener net.Listener, allowUID uint, proxy *cdpProxy, logger io.Writer) error {
	for {
		conn, err := listener.Accept()
		if err != nil {
			return err
		}
		uc, ok := conn.(*net.UnixConn)
		if !ok {
			_ = conn.Close()
			continue
		}
		raw, err := uc.SyscallConn()
		if err != nil {
			_ = conn.Close()
			continue
		}
		var cred *syscall.Ucred
		var controlErr error
		err = raw.Control(func(fd uintptr) {
			cred, controlErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
		})
		if err != nil || controlErr != nil || cred == nil {
			_ = conn.Close()
			continue
		}
		if cred.Uid != uint32(allowUID) {
			fmt.Fprintf(logger, "rejected CDP peer uid=%d pid=%d\n", cred.Uid, cred.Pid)
			_ = conn.Close()
			continue
		}
		proxy.serveController(uc)
	}
}

func waitForSocket(path string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		info, err := os.Stat(path)
		if err == nil && info.Mode()&os.ModeSocket != 0 {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("timed out after %s waiting for %s", timeout, path)
}
