package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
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
	valid := `{"NetworkPredictionOptions":2}`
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
		{name: "wrong value", value: `{"NetworkPredictionOptions":1}`, mode: 0644, uid: uint32(os.Geteuid())},
		{name: "extra policy", value: `{"NetworkPredictionOptions":2,"Other":1}`, mode: 0644, uid: uint32(os.Geteuid())},
		{name: "javascript policy", value: `{"DefaultJavaScriptSetting":2,"NetworkPredictionOptions":2}`, mode: 0644, uid: uint32(os.Geteuid())},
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
	valid := `{"NetworkPredictionOptions":2}`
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
	done := make(chan struct{})
	go func() {
		proxy := newCDPProxy(toWriter, &log)
		_ = serveConnections(listener, uint(os.Geteuid()+1), proxy, &log)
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

func TestLateReplyFromDisconnectedControllerIsDropped(t *testing.T) {
	proxy, commands := newTestProxy(t)
	first, firstDone := connectTestController(t, proxy)
	if err := writeCDPMessage(first, []byte(`{"id":7,"method":"Page.enable"}`)); err != nil {
		t.Fatal(err)
	}
	firstCommand := readTestMessage(t, commands)
	globalID, err := parseRawID(firstCommand["id"])
	if err != nil {
		t.Fatal(err)
	}
	_ = first.Close()
	<-firstDone

	second, _ := connectTestController(t, proxy)
	defer second.Close()
	if err := proxy.handleBrowserMessage([]byte(`{"id":1,"result":{}}`)); err != nil {
		t.Fatal(err)
	}
	secondReader := bufio.NewReader(second)
	_ = second.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	if _, err := readCDPMessage(secondReader); err == nil {
		t.Fatal("late reply was delivered to the next controller")
	}
	_ = second.SetReadDeadline(time.Time{})
	if globalID != 1 {
		t.Fatalf("first global id = %d, want 1", globalID)
	}
}

func TestControllersWithSameClientIDReceiveOnlyTheirOwnReplies(t *testing.T) {
	proxy, commands := newTestProxy(t)
	first, firstDone := connectTestController(t, proxy)
	if err := writeCDPMessage(first, []byte(`{"id":1,"method":"Page.enable"}`)); err != nil {
		t.Fatal(err)
	}
	firstCommand := readTestMessage(t, commands)
	firstGlobalID, _ := parseRawID(firstCommand["id"])
	firstReply := deliverTestMessage(t, proxy, first, []byte(`{"id":1,"result":{"owner":"first"}}`))
	if id, _ := parseRawID(firstReply["id"]); id != 1 {
		t.Fatalf("first client reply id = %d, want 1", id)
	}
	_ = first.Close()
	<-firstDone

	second, _ := connectTestController(t, proxy)
	defer second.Close()
	if err := writeCDPMessage(second, []byte(`{"id":1,"method":"Page.enable"}`)); err != nil {
		t.Fatal(err)
	}
	secondCommand := readTestMessage(t, commands)
	secondGlobalID, _ := parseRawID(secondCommand["id"])
	if secondGlobalID == firstGlobalID {
		t.Fatal("controller generations reused a launcher-global id")
	}
	if err := proxy.handleBrowserMessage([]byte(`{"id":1,"result":{"owner":"first-late"}}`)); err != nil {
		t.Fatal(err)
	}
	secondReader := bufio.NewReader(second)
	_ = second.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	if _, err := readCDPMessage(secondReader); err == nil {
		t.Fatal("reply for first controller reached second controller")
	}
	_ = second.SetReadDeadline(time.Time{})
	secondReply := deliverTestMessage(t, proxy, second, []byte(fmt.Sprintf(`{"id":%d,"result":{"owner":"second"}}`, secondGlobalID)))
	if id, _ := parseRawID(secondReply["id"]); id != 1 {
		t.Fatalf("second client reply id = %d, want 1", id)
	}
	if !bytes.Contains(secondReply["result"], []byte(`"owner":"second"`)) {
		t.Fatalf("second reply = %s", secondReply["result"])
	}
}

func TestBrowserEventsOnlyReachCurrentController(t *testing.T) {
	proxy, _ := newTestProxy(t)
	if err := proxy.handleBrowserMessage([]byte(`{"method":"Page.loadEventFired","params":{}}`)); err != nil {
		t.Fatal(err)
	}
	first, firstDone := connectTestController(t, proxy)
	firstEvent := deliverTestMessage(t, proxy, first, []byte(`{"method":"Page.loadEventFired","params":{"frameId":"first"}}`))
	if !bytes.Contains(firstEvent["params"], []byte(`"first"`)) {
		t.Fatalf("first event = %s", firstEvent["params"])
	}
	_ = first.Close()
	<-firstDone
	if err := proxy.handleBrowserMessage([]byte(`{"method":"Page.loadEventFired","params":{"frameId":"none"}}`)); err != nil {
		t.Fatal(err)
	}
	second, _ := connectTestController(t, proxy)
	defer second.Close()
	secondReader := bufio.NewReader(second)
	_ = second.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	if _, err := readCDPMessage(secondReader); err == nil {
		t.Fatal("event from disconnected period reached the next controller")
	}
	_ = second.SetReadDeadline(time.Time{})
	secondEvent := deliverTestMessage(t, proxy, second, []byte(`{"method":"Page.loadEventFired","params":{"frameId":"second"}}`))
	if !bytes.Contains(secondEvent["params"], []byte(`"second"`)) {
		t.Fatalf("second event = %s", secondEvent["params"])
	}
}

func TestPersistentReplyReaderSurvivesControllerReconnect(t *testing.T) {
	browserCommandsR, browserCommandsW := io.Pipe()
	browserRepliesR, browserRepliesW := io.Pipe()
	proxy := newCDPProxy(browserCommandsW, io.Discard)
	replyDone := make(chan error, 1)
	go func() { replyDone <- proxy.readBrowserReplies(browserRepliesR) }()
	t.Cleanup(func() {
		_ = browserCommandsR.Close()
		_ = browserCommandsW.Close()
		_ = browserRepliesR.Close()
		_ = browserRepliesW.Close()
		proxy.closeCurrent()
	})
	commands := bufio.NewReader(browserCommandsR)

	first, firstDone := connectTestController(t, proxy)
	if err := writeCDPMessage(first, []byte(`{"id":1,"method":"Page.enable"}`)); err != nil {
		t.Fatal(err)
	}
	firstCommand := readTestMessage(t, commands)
	firstGlobalID, _ := parseRawID(firstCommand["id"])
	firstReply := make(chan map[string]json.RawMessage, 1)
	go func() {
		firstReply <- readTestMessage(t, bufio.NewReader(first))
	}()
	if err := writeCDPMessage(browserRepliesW, []byte(fmt.Sprintf(`{"id":%d,"result":{"owner":"first"}}`, firstGlobalID))); err != nil {
		t.Fatal(err)
	}
	if id, _ := parseRawID((<-firstReply)["id"]); id != 1 {
		t.Fatalf("first controller got reply id %d, want 1", id)
	}
	_ = first.Close()
	<-firstDone

	second, _ := connectTestController(t, proxy)
	defer second.Close()
	if err := writeCDPMessage(second, []byte(`{"id":1,"method":"Page.enable"}`)); err != nil {
		t.Fatal(err)
	}
	secondCommand := readTestMessage(t, commands)
	secondGlobalID, _ := parseRawID(secondCommand["id"])
	if secondGlobalID == firstGlobalID {
		t.Fatal("global ids were reused after reconnect")
	}
	if err := writeCDPMessage(browserRepliesW, []byte(fmt.Sprintf(`{"id":%d,"result":{"owner":"late"}}`, firstGlobalID))); err != nil {
		t.Fatal(err)
	}
	if err := writeCDPMessage(browserRepliesW, []byte(fmt.Sprintf(`{"id":%d,"result":{"owner":"second"}}`, secondGlobalID))); err != nil {
		t.Fatal(err)
	}
	secondReply := readTestMessage(t, bufio.NewReader(second))
	if id, _ := parseRawID(secondReply["id"]); id != 1 {
		t.Fatalf("second controller got reply id %d, want 1", id)
	}
}

func TestMalformedControllerDoesNotStopBrowserProxy(t *testing.T) {
	proxy, commands := newTestProxy(t)
	badController, badDone := connectTestController(t, proxy)
	if err := writeCDPMessage(badController, []byte(`{"id":"not-an-integer","method":"Page.enable"}`)); err != nil {
		t.Fatal(err)
	}
	_ = badController.Close()
	<-badDone

	nextController, _ := connectTestController(t, proxy)
	defer nextController.Close()
	if err := writeCDPMessage(nextController, []byte(`{"id":4,"method":"Page.enable"}`)); err != nil {
		t.Fatal(err)
	}
	nextCommand := readTestMessage(t, commands)
	if id, _ := parseRawID(nextCommand["id"]); id != 1 {
		t.Fatalf("browser command id = %d, want 1", id)
	}
}

func TestFakeBrowserProcessKeepsRunningAcrossControllerDisconnect(t *testing.T) {
	if os.Getenv("GOBLIN_FAKE_BROWSER_PROCESS") == "1" {
		select {}
	}
	proc := exec.Command(os.Args[0], "-test.run=^TestFakeBrowserProcessKeepsRunningAcrossControllerDisconnect$")
	proc.Env = append(os.Environ(), "GOBLIN_FAKE_BROWSER_PROCESS=1")
	if err := proc.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = proc.Process.Kill()
		_ = proc.Wait()
	}()
	socketPath := filepath.Join(t.TempDir(), "cdp.sock")
	listener, err := net.Listen("unix", socketPath)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	browserCommands, browserCommandWriter, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer browserCommands.Close()
	defer browserCommandWriter.Close()
	browserReplies, browserReplyWriter, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer browserReplies.Close()
	defer browserReplyWriter.Close()
	proxy := newCDPProxy(browserCommandWriter, io.Discard)
	serveDone := make(chan error, 1)
	go func() { serveDone <- serveConnections(listener, uint(os.Geteuid()), proxy, io.Discard) }()

	first, err := net.Dial("unix", socketPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeCDPMessage(first, []byte(`{"id":1,"method":"Page.enable"}`)); err != nil {
		t.Fatal(err)
	}
	if id, err := parseRawID(readTestMessage(t, bufio.NewReader(browserCommands))["id"]); err != nil || id != 1 {
		t.Fatalf("first command id = %d, error = %v", id, err)
	}
	_ = first.Close()

	second, err := net.Dial("unix", socketPath)
	if err != nil {
		t.Fatalf("launcher did not accept a reconnect: %v", err)
	}
	if err := writeCDPMessage(second, []byte(`{"id":1,"method":"Page.enable"}`)); err != nil {
		t.Fatal(err)
	}
	if id, err := parseRawID(readTestMessage(t, bufio.NewReader(browserCommands))["id"]); err != nil || id != 2 {
		t.Fatalf("reconnected command global id = %d, error = %v", id, err)
	}
	_ = second.Close()
	_ = listener.Close()
	<-serveDone
	if err := proc.Process.Signal(syscall.Signal(0)); err != nil {
		t.Fatalf("fake browser exited on controller disconnect: %v", err)
	}
}

func newTestProxy(t *testing.T) (*cdpProxy, *bufio.Reader) {
	t.Helper()
	browserCommandsR, browserCommandsW := io.Pipe()
	browserRepliesR, browserRepliesW := io.Pipe()
	proxy := newCDPProxy(browserCommandsW, io.Discard)
	go func() { _ = proxy.readBrowserReplies(browserRepliesR) }()
	t.Cleanup(func() {
		_ = browserCommandsR.Close()
		_ = browserCommandsW.Close()
		_ = browserRepliesR.Close()
		_ = browserRepliesW.Close()
		proxy.closeCurrent()
	})
	return proxy, bufio.NewReader(browserCommandsR)
}

func connectTestController(t *testing.T, proxy *cdpProxy) (net.Conn, <-chan struct{}) {
	t.Helper()
	client, server := net.Pipe()
	done := make(chan struct{})
	go func() {
		proxy.serveController(server)
		close(done)
	}()
	deadline := time.Now().Add(time.Second)
	for {
		proxy.mu.Lock()
		attached := proxy.current == server
		proxy.mu.Unlock()
		if attached {
			return client, done
		}
		if time.Now().After(deadline) {
			t.Fatal("controller did not attach")
		}
		time.Sleep(time.Millisecond)
	}
}

func readTestMessage(t *testing.T, reader *bufio.Reader) map[string]json.RawMessage {
	t.Helper()
	message, err := readCDPMessage(reader)
	if err != nil {
		t.Fatal(err)
	}
	fields, err := decodeCDPObject(message)
	if err != nil {
		t.Fatal(err)
	}
	return fields
}

func deliverTestMessage(t *testing.T, proxy *cdpProxy, conn net.Conn, message []byte) map[string]json.RawMessage {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- proxy.handleBrowserMessage(message) }()
	fields := readTestMessage(t, bufio.NewReader(conn))
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	return fields
}

func testMethodAndParams(t *testing.T, fields map[string]json.RawMessage) (string, string) {
	t.Helper()
	var method string
	if err := json.Unmarshal(fields["method"], &method); err != nil {
		t.Fatal(err)
	}
	return method, string(fields["params"])
}

func sendTestCommand(t *testing.T, conn net.Conn, commands *bufio.Reader, message string) {
	t.Helper()
	if err := writeCDPMessage(conn, []byte(message)); err != nil {
		t.Fatal(err)
	}
	readTestMessage(t, commands)
}

func describeTestCommand(t *testing.T, fields map[string]json.RawMessage) string {
	t.Helper()
	method, params := testMethodAndParams(t, fields)
	session := ""
	if raw, found := fields["sessionId"]; found {
		_ = json.Unmarshal(raw, &session)
	}
	return session + " " + method + " " + params
}

func TestControllerThatReleasedItsSessionsLeavesNothingToClose(t *testing.T) {
	proxy, commands := newTestProxy(t)
	first, firstDone := connectTestController(t, proxy)
	sendTestCommand(t, first, commands, `{"id":1,"method":"Target.setAutoAttach","params":{"autoAttach":true,"waitForDebuggerOnStart":true,"flatten":true}}`)
	deliverTestMessage(t, proxy, first, []byte(`{"method":"Target.attachedToTarget","params":{"sessionId":"page-a","targetInfo":{"targetId":"target-a","type":"page"},"waitingForDebugger":true}}`))
	sendTestCommand(t, first, commands, `{"id":2,"sessionId":"page-a","method":"Fetch.enable","params":{"patterns":[{"urlPattern":"*","resourceType":"Document"}]}}`)
	sendTestCommand(t, first, commands, `{"id":3,"method":"Target.detachFromTarget","params":{"sessionId":"page-a"}}`)
	deliverTestMessage(t, proxy, first, []byte(`{"method":"Target.detachedFromTarget","params":{"sessionId":"page-a","targetId":"target-a"}}`))
	sendTestCommand(t, first, commands, `{"id":4,"method":"Target.setAutoAttach","params":{"autoAttach":false,"waitForDebuggerOnStart":false,"flatten":true}}`)
	_ = first.Close()
	<-firstDone
	second, _ := connectTestController(t, proxy)
	defer second.Close()
	if err := writeCDPMessage(second, []byte(`{"id":1,"method":"Page.enable","sessionId":"page-c"}`)); err != nil {
		t.Fatal(err)
	}
	if method, _ := testMethodAndParams(t, readTestMessage(t, commands)); method != "Page.enable" {
		t.Fatalf("next command = %s, want Page.enable with no cleanup before it", method)
	}
}

func TestDeadControllerRunningPagesAreHeldAndWaitingPagesClosed(t *testing.T) {
	proxy, commands := newTestProxy(t)
	first, firstDone := connectTestController(t, proxy)
	sendTestCommand(t, first, commands, `{"id":1,"method":"Target.setAutoAttach","params":{"autoAttach":true,"waitForDebuggerOnStart":true,"flatten":true}}`)
	deliverTestMessage(t, proxy, first, []byte(`{"method":"Target.attachedToTarget","params":{"sessionId":"page-a","targetInfo":{"targetId":"target-a","type":"page"},"waitingForDebugger":true}}`))
	sendTestCommand(t, first, commands, `{"id":2,"sessionId":"page-a","method":"Fetch.enable","params":{"patterns":[{"urlPattern":"*","resourceType":"Document"}]}}`)
	sendTestCommand(t, first, commands, `{"id":5,"sessionId":"page-a","method":"Runtime.runIfWaitingForDebugger","params":{}}`)
	deliverTestMessage(t, proxy, first, []byte(`{"method":"Target.attachedToTarget","params":{"sessionId":"page-n","targetInfo":{"targetId":"target-n","type":"page"},"waitingForDebugger":true}}`))
	deliverTestMessage(t, proxy, first, []byte(`{"method":"Target.attachedToTarget","sessionId":"page-a","params":{"sessionId":"frame-f","targetInfo":{"targetId":"target-f","type":"iframe"},"waitingForDebugger":true}}`))
	sendTestCommand(t, first, commands, `{"id":3,"sessionId":"frame-f","method":"Fetch.enable","params":{"patterns":[{"urlPattern":"*","resourceType":"Document"}]}}`)
	deliverTestMessage(t, proxy, first, []byte(`{"method":"Target.attachedToTarget","params":{"sessionId":"worker-w","targetInfo":{"targetId":"target-w","type":"worker"},"waitingForDebugger":true}}`))
	deliverTestMessage(t, proxy, first, []byte(`{"method":"Target.attachedToTarget","params":{"sessionId":"page-u","targetInfo":{"targetId":"target-u","type":"page"},"waitingForDebugger":false}}`))
	deliverTestMessage(t, proxy, first, []byte(`{"method":"Fetch.requestPaused","sessionId":"page-a","params":{"requestId":"decided","request":{"url":"http://a.test/","method":"GET"}}}`))
	deliverTestMessage(t, proxy, first, []byte(`{"method":"Fetch.requestPaused","sessionId":"page-a","params":{"requestId":"undecided","request":{"url":"http://b.test/","method":"POST"}}}`))
	deliverTestMessage(t, proxy, first, []byte(`{"method":"Fetch.requestPaused","sessionId":"frame-f","params":{"requestId":"frame-undecided","request":{"url":"http://b.test/frame","method":"GET"}}}`))
	sendTestCommand(t, first, commands, `{"id":4,"sessionId":"page-a","method":"Fetch.continueRequest","params":{"requestId":"decided"}}`)
	_ = first.Close()
	var got []string
	hold := `Fetch.enable {"patterns":[{"requestStage":"Request","resourceType":"Document","urlPattern":"*"}]}`
	for range 6 {
		got = append(got, describeTestCommand(t, readTestMessage(t, commands)))
	}
	<-firstDone
	want := []string{
		`frame-f Fetch.failRequest {"errorReason":"BlockedByClient","requestId":"frame-undecided"}`,
		`page-a Fetch.failRequest {"errorReason":"BlockedByClient","requestId":"undecided"}`,
		`page-a ` + hold,
		` Target.closeTarget {"targetId":"target-n"}`,
		`page-u ` + hold,
		` Target.detachFromTarget {"sessionId":"worker-w"}`,
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("cleanup commands =\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}

	late := make(chan error, 1)
	go func() {
		late <- proxy.handleBrowserMessage([]byte(`{"method":"Fetch.requestPaused","sessionId":"page-a","params":{"requestId":"late","request":{"url":"http://b.test/","method":"GET"}}}`))
	}()
	if command := describeTestCommand(t, readTestMessage(t, commands)); command != `page-a Fetch.failRequest {"errorReason":"BlockedByClient","requestId":"late"}` {
		t.Fatalf("late pause command = %s", command)
	}
	if err := <-late; err != nil {
		t.Fatal(err)
	}

	second, _ := connectTestController(t, proxy)
	defer second.Close()
	if err := proxy.handleBrowserMessage([]byte(`{"method":"Page.loadEventFired","sessionId":"page-a","params":{}}`)); err != nil {
		t.Fatal(err)
	}
	popup := make(chan error, 1)
	go func() {
		popup <- proxy.handleBrowserMessage([]byte(`{"method":"Target.attachedToTarget","sessionId":"page-a","params":{"sessionId":"popup-p","targetInfo":{"targetId":"target-p","type":"page"},"waitingForDebugger":true}}`))
	}()
	if command := describeTestCommand(t, readTestMessage(t, commands)); command != ` Target.closeTarget {"targetId":"target-p"}` {
		t.Fatalf("page under a dead session command = %s", command)
	}
	if err := <-popup; err != nil {
		t.Fatal(err)
	}
	secondReader := bufio.NewReader(second)
	_ = second.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	if _, err := readCDPMessage(secondReader); err == nil {
		t.Fatal("an event from a dead session reached the next controller")
	}
	_ = second.SetReadDeadline(time.Time{})
	event := deliverTestMessage(t, proxy, second, []byte(`{"method":"Target.targetCreated","params":{"targetInfo":{"targetId":"new"}}}`))
	if method, _ := testMethodAndParams(t, event); method != "Target.targetCreated" {
		t.Fatalf("root event = %s", method)
	}
}

func TestPageAttachedWithNoControllerIsHeldOrClosed(t *testing.T) {
	proxy, commands := newTestProxy(t)
	for _, tc := range []struct{ message, want string }{
		{`{"method":"Target.attachedToTarget","params":{"sessionId":"orphan-page","targetInfo":{"targetId":"target-o","type":"page"},"waitingForDebugger":true}}`, ` Target.closeTarget {"targetId":"target-o"}`},
		{`{"method":"Target.attachedToTarget","params":{"sessionId":"running-page","targetInfo":{"targetId":"target-r","type":"page"},"waitingForDebugger":false}}`, `running-page Fetch.enable {"patterns":[{"requestStage":"Request","resourceType":"Document","urlPattern":"*"}]}`},
		{`{"method":"Target.attachedToTarget","params":{"sessionId":"orphan-worker","targetInfo":{"targetId":"target-w","type":"worker"}}}`, ` Target.detachFromTarget {"sessionId":"orphan-worker"}`},
	} {
		done := make(chan error, 1)
		go func() { done <- proxy.handleBrowserMessage([]byte(tc.message)) }()
		if command := describeTestCommand(t, readTestMessage(t, commands)); command != tc.want {
			t.Fatalf("no-controller attach command = %s, want %s", command, tc.want)
		}
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
}
