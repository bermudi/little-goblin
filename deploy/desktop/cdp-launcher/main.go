package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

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

	var active sync.WaitGroup
	go serveConnections(listener, o.allowUID, cmdPipeW, replyPipeR, os.Stderr, &active)
	select {
	case err := <-done:
		_ = listener.Close()
		active.Wait()
		_ = os.Remove(socketPath)
		if err == nil {
			return errors.New("Chromium exited successfully")
		}
		return fmt.Errorf("Chromium exited: %w", err)
	case <-signals:
		_ = browser.Process.Signal(syscall.SIGTERM)
		var err error
		select {
		case err = <-done:
		case <-time.After(5 * time.Second):
			_ = browser.Process.Kill()
			err = <-done
		}
		_ = listener.Close()
		active.Wait()
		_ = os.Remove(socketPath)
		return fmt.Errorf("stopped: %w", err)
	}
}

func serveConnections(listener net.Listener, allowUID uint, toBrowser, fromBrowser *os.File, logger io.Writer, active *sync.WaitGroup) {
	for {
		conn, err := listener.Accept()
		if err != nil {
			return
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
		active.Add(1)
		go func() {
			defer active.Done()
			relay(conn, toBrowser, fromBrowser)
		}()
		active.Wait()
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

func relay(conn net.Conn, toBrowser, fromBrowser *os.File) {
	defer conn.Close()
	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(toBrowser, conn)
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(conn, fromBrowser)
		done <- struct{}{}
	}()
	<-done
}
