package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sort"
	"strconv"
	"sync"
)

const maxCDPMessageSize = 32 * 1024 * 1024

type pendingReply struct {
	generation uint64
	clientID   json.RawMessage
}

type sessionState struct {
	generation uint64
	targetID   string
	page       bool
	waiting    bool
	fetch      bool
	autoAttach bool
	released   bool
	paused     map[string]struct{}
}

const releasedFetchPattern = "goblin-launcher-released:*"

type cdpProxy struct {
	mu         sync.Mutex
	writeMu    sync.Mutex
	toBrowser  io.Writer
	current    net.Conn
	generation uint64
	nextID     uint64
	pending    map[uint64]pendingReply
	sessions   map[string]*sessionState
	rootTarget bool
	logger     io.Writer
}

func newCDPProxy(toBrowser io.Writer, logger io.Writer) *cdpProxy {
	return &cdpProxy{
		toBrowser: toBrowser,
		pending:   make(map[uint64]pendingReply),
		sessions:  make(map[string]*sessionState),
		logger:    logger,
	}
}

func (p *cdpProxy) attach(conn net.Conn) uint64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.current = conn
	return p.generation
}

func (p *cdpProxy) disconnect(conn net.Conn, generation uint64) {
	p.mu.Lock()
	if p.current != conn || p.generation != generation {
		p.mu.Unlock()
		return
	}
	p.current = nil
	p.generation++
	for id, pending := range p.pending {
		if pending.generation == generation {
			delete(p.pending, id)
		}
	}
	cleanup := p.cleanupCommandsLocked()
	p.mu.Unlock()
	p.sendCleanup(cleanup)
}

func (p *cdpProxy) cleanupCommandsLocked() [][]byte {
	var commands [][]byte
	if p.rootTarget {
		commands = append(commands,
			p.launcherCommandLocked("", "Target.setAutoAttach", map[string]any{"autoAttach": false, "waitForDebuggerOnStart": false, "flatten": true}),
			p.launcherCommandLocked("", "Target.setDiscoverTargets", map[string]any{"discover": false}),
		)
		p.rootTarget = false
	}
	sessions := make([]string, 0, len(p.sessions))
	for session, state := range p.sessions {
		if !state.released {
			sessions = append(sessions, session)
		}
	}
	sort.Strings(sessions)
	for _, session := range sessions {
		state := p.sessions[session]
		if !state.fetch {
			delete(p.sessions, session)
			if state.waiting && state.page && state.targetID != "" {
				commands = append(commands, p.launcherCommandLocked("", "Target.closeTarget", map[string]any{"targetId": state.targetID}))
				continue
			}
			commands = append(commands, p.launcherCommandLocked("", "Target.detachFromTarget", map[string]any{"sessionId": session}))
			continue
		}
		state.released = true
		commands = append(commands, p.launcherCommandLocked(session, "Fetch.enable", map[string]any{
			"patterns": []map[string]any{{"urlPattern": releasedFetchPattern}},
		}))
		if state.autoAttach {
			commands = append(commands, p.launcherCommandLocked(session, "Target.setAutoAttach", map[string]any{"autoAttach": false, "waitForDebuggerOnStart": false, "flatten": true}))
		}
		requests := make([]string, 0, len(state.paused))
		for request := range state.paused {
			requests = append(requests, request)
		}
		sort.Strings(requests)
		for _, request := range requests {
			commands = append(commands, p.failPausedLocked(session, request))
		}
		state.paused = make(map[string]struct{})
	}
	return commands
}

func (p *cdpProxy) failPausedLocked(session, request string) []byte {
	return p.launcherCommandLocked(session, "Fetch.failRequest", map[string]any{"requestId": request, "errorReason": "BlockedByClient"})
}

func (p *cdpProxy) launcherCommandLocked(session, method string, params map[string]any) []byte {
	p.nextID++
	message := map[string]any{"id": p.nextID, "method": method, "params": params}
	if session != "" {
		message["sessionId"] = session
	}
	encoded, err := json.Marshal(message)
	if err != nil {
		return nil
	}
	return encoded
}

func (p *cdpProxy) sendCleanup(commands [][]byte) {
	if len(commands) == 0 {
		return
	}
	for _, command := range commands {
		if command == nil {
			continue
		}
		if err := p.writeBrowser(command); err != nil {
			fmt.Fprintf(p.logger, "CDP controller cleanup write failed: %v\n", err)
			return
		}
	}
	fmt.Fprintf(p.logger, "released CDP target state left by a closed controller: %d commands\n", len(commands))
}

func (p *cdpProxy) closeCurrent() {
	p.mu.Lock()
	conn := p.current
	generation := p.generation
	p.mu.Unlock()
	if conn != nil {
		p.closeController(conn, generation)
	}
}

func (p *cdpProxy) closeController(conn net.Conn, generation uint64) {
	_ = conn.Close()
	p.disconnect(conn, generation)
}

func (p *cdpProxy) serveController(conn net.Conn) {
	generation := p.attach(conn)
	defer func() {
		p.disconnect(conn, generation)
		_ = conn.Close()
	}()
	reader := bufio.NewReader(conn)
	for {
		message, err := readCDPMessage(reader)
		if err != nil {
			if !errors.Is(err, io.EOF) {
				fmt.Fprintf(p.logger, "rejected malformed CDP controller message: %v\n", err)
			}
			return
		}
		fields, err := decodeCDPObject(message)
		if err != nil {
			fmt.Fprintf(p.logger, "rejected malformed CDP controller message: %v\n", err)
			return
		}
		clientID, err := parseMessageID(fields)
		if err != nil {
			fmt.Fprintf(p.logger, "rejected malformed CDP controller message: %v\n", err)
			return
		}
		p.mu.Lock()
		if p.current != conn || p.generation != generation {
			p.mu.Unlock()
			return
		}
		if p.nextID == ^uint64(0) {
			p.mu.Unlock()
			fmt.Fprintln(p.logger, "rejected CDP controller command: launcher id space exhausted")
			return
		}
		p.trackControllerCommandLocked(fields)
		p.nextID++
		globalID := p.nextID
		fields["id"] = json.RawMessage(strconv.FormatUint(globalID, 10))
		p.pending[globalID] = pendingReply{generation: generation, clientID: clientID}
		p.mu.Unlock()
		encoded, err := json.Marshal(fields)
		if err != nil {
			p.disconnect(conn, generation)
			return
		}
		if err := p.writeBrowser(encoded); err != nil {
			fmt.Fprintf(p.logger, "CDP browser command pipe write failed: %v\n", err)
			p.disconnect(conn, generation)
			return
		}
	}
}

func (p *cdpProxy) readBrowserReplies(reader io.Reader) error {
	buffered := bufio.NewReader(reader)
	for {
		message, err := readCDPMessage(buffered)
		if err != nil {
			return fmt.Errorf("read Chromium CDP reply: %w", err)
		}
		if err := p.handleBrowserMessage(message); err != nil {
			return fmt.Errorf("dispatch Chromium CDP message: %w", err)
		}
	}
}

func (p *cdpProxy) handleBrowserMessage(message []byte) error {
	fields, err := decodeCDPObject(message)
	if err != nil {
		return err
	}
	rawID, hasID := fields["id"]
	p.mu.Lock()
	conn := p.current
	generation := p.generation
	if !hasID {
		forward, cleanup := p.trackBrowserEventLocked(fields, conn != nil)
		p.mu.Unlock()
		p.sendCleanup(cleanup)
		if conn != nil && forward {
			if err := writeCDPMessage(conn, message); err != nil {
				p.closeController(conn, generation)
			}
		}
		return nil
	}
	globalID, err := parseRawID(rawID)
	if err != nil {
		p.mu.Unlock()
		return fmt.Errorf("decode Chromium reply id: %w", err)
	}
	pending, found := p.pending[globalID]
	if found {
		delete(p.pending, globalID)
	}
	if !found || conn == nil || pending.generation != p.generation {
		p.mu.Unlock()
		return nil
	}
	fields["id"] = pending.clientID
	generation = pending.generation
	p.mu.Unlock()
	encoded, err := json.Marshal(fields)
	if err != nil {
		return err
	}
	if err := writeCDPMessage(conn, encoded); err != nil {
		p.closeController(conn, generation)
	}
	return nil
}

func stringField(fields map[string]json.RawMessage, name string) string {
	var value string
	if err := json.Unmarshal(fields[name], &value); err != nil {
		return ""
	}
	return value
}

func paramString(fields map[string]json.RawMessage, name string) string {
	var params map[string]json.RawMessage
	if err := json.Unmarshal(fields["params"], &params); err != nil {
		return ""
	}
	return stringField(params, name)
}

type attachedTargetParams struct {
	Waiting    bool `json:"waitingForDebugger"`
	TargetInfo struct {
		TargetID string `json:"targetId"`
		Type     string `json:"type"`
	} `json:"targetInfo"`
}

func attachedTarget(fields map[string]json.RawMessage) attachedTargetParams {
	var params attachedTargetParams
	_ = json.Unmarshal(fields["params"], &params)
	return params
}

func (p *cdpProxy) trackControllerCommandLocked(fields map[string]json.RawMessage) {
	method := stringField(fields, "method")
	session := stringField(fields, "sessionId")
	if session == "" {
		if method == "Target.setAutoAttach" || method == "Target.setDiscoverTargets" {
			p.rootTarget = true
		}
		return
	}
	state, found := p.sessions[session]
	if !found || state.released || state.generation != p.generation {
		return
	}
	switch method {
	case "Fetch.enable":
		state.fetch = true
	case "Runtime.runIfWaitingForDebugger":
		state.waiting = false
	case "Target.setAutoAttach":
		state.autoAttach = true
	case "Fetch.continueRequest", "Fetch.failRequest", "Fetch.fulfillRequest", "Fetch.continueResponse", "Fetch.continueWithAuth":
		delete(state.paused, paramString(fields, "requestId"))
	}
}

func (p *cdpProxy) trackBrowserEventLocked(fields map[string]json.RawMessage, controller bool) (bool, [][]byte) {
	method := stringField(fields, "method")
	switch method {
	case "Target.attachedToTarget":
		session := paramString(fields, "sessionId")
		if session == "" {
			break
		}
		attached := attachedTarget(fields)
		parent, hasParent := p.sessions[stringField(fields, "sessionId")]
		if !controller || (hasParent && parent.released) {
			if attached.Waiting && attached.TargetInfo.Type == "page" && attached.TargetInfo.TargetID != "" {
				return false, [][]byte{p.launcherCommandLocked("", "Target.closeTarget", map[string]any{"targetId": attached.TargetInfo.TargetID})}
			}
			return false, [][]byte{p.launcherCommandLocked("", "Target.detachFromTarget", map[string]any{"sessionId": session})}
		}
		p.sessions[session] = &sessionState{
			generation: p.generation,
			targetID:   attached.TargetInfo.TargetID,
			page:       attached.TargetInfo.Type == "page",
			waiting:    attached.Waiting,
			paused:     make(map[string]struct{}),
		}
	case "Target.detachedFromTarget":
		delete(p.sessions, paramString(fields, "sessionId"))
	}
	session := stringField(fields, "sessionId")
	if session == "" {
		return true, nil
	}
	state, found := p.sessions[session]
	if !found {
		return true, nil
	}
	if state.released {
		if method == "Fetch.requestPaused" {
			return false, [][]byte{p.failPausedLocked(session, paramString(fields, "requestId"))}
		}
		return false, nil
	}
	if method == "Fetch.requestPaused" {
		state.paused[paramString(fields, "requestId")] = struct{}{}
	}
	return true, nil
}

func (p *cdpProxy) writeBrowser(message []byte) error {
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	return writeFull(p.toBrowser, append(message, 0))
}

func readCDPMessage(reader *bufio.Reader) ([]byte, error) {
	var message []byte
	for {
		part, err := reader.ReadSlice(0)
		if len(message)+len(part) > maxCDPMessageSize+1 {
			return nil, errors.New("CDP message exceeds 32 MiB")
		}
		message = append(message, part...)
		if err == nil {
			return message[:len(message)-1], nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			if len(message) > 0 {
				return nil, errors.New("unterminated CDP message")
			}
			return nil, err
		}
	}
}

func decodeCDPObject(message []byte) (map[string]json.RawMessage, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(message, &fields); err != nil {
		return nil, err
	}
	if fields == nil {
		return nil, errors.New("CDP message must be a JSON object")
	}
	return fields, nil
}

func parseMessageID(fields map[string]json.RawMessage) (json.RawMessage, error) {
	raw, found := fields["id"]
	if !found {
		return nil, errors.New("CDP controller command has no id")
	}
	if _, err := parseRawID(raw); err != nil {
		return nil, err
	}
	return append(json.RawMessage(nil), raw...), nil
}

func parseRawID(raw json.RawMessage) (uint64, error) {
	var number json.Number
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&number); err != nil {
		return 0, errors.New("CDP message id must be an unsigned integer")
	}
	id, err := strconv.ParseUint(number.String(), 10, 64)
	if err != nil {
		return 0, errors.New("CDP message id must be an unsigned integer")
	}
	return id, nil
}

func writeCDPMessage(writer io.Writer, message []byte) error {
	return writeFull(writer, append(message, 0))
}

func writeFull(writer io.Writer, message []byte) error {
	for len(message) > 0 {
		n, err := writer.Write(message)
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
		message = message[n:]
	}
	return nil
}
