package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"tailscale.com/client/local"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/netns"
	"tailscale.com/tsnet"
)

const (
	// HostPrefix marks a tailnet device as a Sightline node.
	HostPrefix = "sightline-"
	// AppPort is the tailnet port every Sightline node listens on.
	AppPort = 47800
	// UIOrigin is the only web origin allowed to open the local API.
	UIOrigin = "sightline.local"

	magic        = "SLT1"
	kindProbe    = 'P'
	kindCall     = 'C'
	answerAccept = 'A'
	answerDeny   = 'D'
	answerBusy   = 'B'
	answerNobody = 'T'

	frameText   = 1
	frameBinary = 2
	maxFrame    = 64 << 20
	maxHello    = 16 << 10
	ringTimeout = 45 * time.Second
)

// Config is everything the tunnel is started with.
type Config struct {
	Dir        string
	Hostname   string
	API        string
	Token      string
	ControlURL string
	AuthKey    string
	Verbose    bool
	WatchStdin bool
}

// PeerInfo describes one tailnet device as the UI sees it.
type PeerInfo struct {
	ID        string          `json:"id"`
	Host      string          `json:"host"`
	Name      string          `json:"name"`
	DNS       string          `json:"dns"`
	IP        string          `json:"ip"`
	OS        string          `json:"os"`
	Online    bool            `json:"online"`
	User      string          `json:"user"`
	Login     string          `json:"login"`
	Pic       string          `json:"pic,omitempty"`
	Active    bool            `json:"active"`
	Direct    bool            `json:"direct"`
	Relay     string          `json:"relay,omitempty"`
	Addr      string          `json:"addr,omitempty"`
	Reachable bool            `json:"reachable"`
	Presence  json.RawMessage `json:"presence,omitempty"`
}

// State is the full picture pushed to the UI whenever it changes.
type State struct {
	T       string     `json:"t"`
	Version string     `json:"version"`
	Node    string     `json:"node"`
	Backend string     `json:"backend"`
	AuthURL string     `json:"authUrl,omitempty"`
	Tailnet string     `json:"tailnet,omitempty"`
	Self    *PeerInfo  `json:"self,omitempty"`
	Peers   []PeerInfo `json:"peers"`
	Health  []string   `json:"health,omitempty"`
	Err     string     `json:"err,omitempty"`
}

type probeResult struct {
	ok       bool
	presence json.RawMessage
	at       time.Time
	busy     bool
}

type pendingCall struct {
	id     string
	conn   net.Conn
	br     *bufio.Reader
	from   PeerInfo
	hello  json.RawMessage
	peeked chan error
	accept chan *websocket.Conn
	deny   chan byte
	done   chan struct{}
}

// Hub owns the embedded Tailscale node and the loopback API.
type Hub struct {
	cfg    Config
	node   string
	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}

	apiLn   net.Listener
	httpSrv *http.Server

	mu        sync.Mutex
	srv       *tsnet.Server
	lc        *local.Client
	startErr  string
	subs      map[chan []byte]struct{}
	lastState []byte
	presence  json.RawMessage
	pending   map[string]*pendingCall
	probes    map[string]*probeResult
	kick      chan struct{}

	// throttle, in bytes per second, slows what this side sends to a peer.
	// Tests use it to stand in for a slow uplink; it is ignored unless the
	// tunnel runs against a test coordination server.
	throttle atomic.Int64
}

// NewHub starts the loopback API at once and brings Tailscale up behind it.
func NewHub(cfg Config) (*Hub, error) {
	ln, err := net.Listen("tcp", cfg.API)
	if err != nil {
		return nil, fmt.Errorf("local API: %w", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	h := &Hub{
		cfg:      cfg,
		node:     nodeName(cfg.Hostname),
		ctx:      ctx,
		cancel:   cancel,
		done:     make(chan struct{}),
		apiLn:    ln,
		subs:     map[chan []byte]struct{}{},
		pending:  map[string]*pendingCall{},
		probes:   map[string]*probeResult{},
		presence: json.RawMessage(`{}`),
		kick:     make(chan struct{}, 1),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/events", h.guard(h.handleEvents))
	mux.HandleFunc("/peer", h.guard(h.handlePeer))
	mux.HandleFunc("/accept", h.guard(h.handleAccept))
	mux.HandleFunc("/state", h.guard(h.handleState))
	h.httpSrv = &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go h.httpSrv.Serve(ln)
	go h.startTailscale()
	go h.stateLoop()
	go h.probeLoop()
	return h, nil
}

// APIAddr is the address the local API ended up on.
func (h *Hub) APIAddr() string { return h.apiLn.Addr().String() }

// Done closes when the hub has shut itself down.
func (h *Hub) Done() <-chan struct{} { return h.done }

// Close stops the API and takes the node off the tailnet.
func (h *Hub) Close() {
	h.cancel()
	h.httpSrv.Close()
	h.mu.Lock()
	srv := h.srv
	for _, p := range h.pending {
		p.conn.Close()
	}
	h.mu.Unlock()
	if srv != nil {
		srv.Close()
	}
}

func (h *Hub) startTailscale() {
	if h.cfg.ControlURL != "" {
		// A local test control server is reached over loopback, which the
		// interface binding used for real networks would break.
		netns.SetEnabled(false)
	}
	srv := &tsnet.Server{
		Dir:        filepath.Join(h.cfg.Dir, "tsnet"),
		Hostname:   h.node,
		ControlURL: h.cfg.ControlURL,
		AuthKey:    h.cfg.AuthKey,
		UserLogf:   log.Printf,
		Logf:       func(string, ...any) {},
	}
	if h.cfg.Verbose {
		srv.Logf = log.Printf
	}
	fail := func(err error) {
		log.Printf("tailscale: %v", err)
		h.mu.Lock()
		h.startErr = err.Error()
		h.mu.Unlock()
		h.poke()
	}
	if err := srv.Start(); err != nil {
		fail(err)
		return
	}
	lc, err := srv.LocalClient()
	if err != nil {
		fail(err)
		return
	}
	ln, err := srv.Listen("tcp", ":"+strconv.Itoa(AppPort))
	if err != nil {
		fail(err)
		return
	}
	h.mu.Lock()
	h.srv, h.lc = srv, lc
	h.mu.Unlock()
	h.poke()
	go func() {
		<-h.ctx.Done()
		ln.Close()
	}()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if h.ctx.Err() == nil {
				log.Printf("tailnet listener stopped: %v", err)
			}
			return
		}
		go h.handleTailnetConn(conn)
	}
}

func (h *Hub) client() (*tsnet.Server, *local.Client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.srv, h.lc
}

func (h *Hub) poke() {
	select {
	case h.kick <- struct{}{}:
	default:
	}
}

// ---------------------------------------------------------------- state

func isAppNode(host string) bool { return strings.HasPrefix(strings.ToLower(host), HostPrefix) }

func (h *Hub) peerInfo(st *ipnstate.Status, p *ipnstate.PeerStatus) PeerInfo {
	info := PeerInfo{
		ID:     string(p.ID),
		Host:   p.HostName,
		Name:   strings.TrimPrefix(strings.ToLower(p.HostName), HostPrefix),
		DNS:    strings.TrimSuffix(p.DNSName, "."),
		OS:     p.OS,
		Online: p.Online,
		Active: p.Active,
		Relay:  p.Relay,
		Addr:   p.CurAddr,
		Direct: p.CurAddr != "",
	}
	for _, ip := range p.TailscaleIPs {
		if ip.Is4() {
			info.IP = ip.String()
			break
		}
	}
	if info.IP == "" && len(p.TailscaleIPs) > 0 {
		info.IP = p.TailscaleIPs[0].String()
	}
	if u, ok := st.User[p.UserID]; ok {
		info.User, info.Login, info.Pic = u.DisplayName, u.LoginName, u.ProfilePicURL
	}
	return info
}

func (h *Hub) buildState() *State {
	st := &State{T: "state", Version: Version, Node: h.node, Backend: "Starting", Peers: []PeerInfo{}}
	h.mu.Lock()
	lc, startErr := h.lc, h.startErr
	h.mu.Unlock()
	if lc == nil {
		if startErr != "" {
			st.Backend, st.Err = "Error", startErr
		}
		return st
	}
	ctx, cancel := context.WithTimeout(h.ctx, 4*time.Second)
	defer cancel()
	s, err := lc.Status(ctx)
	if err != nil {
		st.Err = err.Error()
		return st
	}
	st.Backend = s.BackendState
	st.AuthURL = s.AuthURL
	if s.BackendState != "Running" {
		st.Health = s.Health
	}
	if s.CurrentTailnet != nil {
		st.Tailnet = s.CurrentTailnet.Name
	}
	if s.Self != nil {
		self := h.peerInfo(s, s.Self)
		self.Online = s.BackendState == "Running"
		st.Self = &self
	}
	now := time.Now()
	h.mu.Lock()
	for _, p := range s.Peer {
		if !isAppNode(p.HostName) {
			continue
		}
		info := h.peerInfo(s, p)
		if pr := h.probes[info.IP]; pr != nil && now.Sub(pr.at) < 25*time.Second {
			info.Reachable = pr.ok
			if pr.ok {
				info.Presence = pr.presence
			}
		}
		st.Peers = append(st.Peers, info)
	}
	h.mu.Unlock()
	sort.Slice(st.Peers, func(i, j int) bool {
		a, b := st.Peers[i], st.Peers[j]
		if a.Reachable != b.Reachable {
			return a.Reachable
		}
		if a.Online != b.Online {
			return a.Online
		}
		return a.Name < b.Name
	})
	return st
}

func (h *Hub) stateLoop() {
	t := time.NewTicker(1 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-h.ctx.Done():
			return
		case <-t.C:
		case <-h.kick:
		}
		b, err := json.Marshal(h.buildState())
		if err != nil {
			continue
		}
		h.mu.Lock()
		changed := !bytes.Equal(b, h.lastState)
		h.lastState = b
		h.mu.Unlock()
		if changed {
			h.broadcast(b)
		}
	}
}

func (h *Hub) broadcast(msg []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs {
		select {
		case ch <- msg:
		default:
			// A UI that stopped reading gets the newest state when it catches up.
		}
	}
}

func (h *Hub) subscribers() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.subs)
}

// ---------------------------------------------------------------- presence probes

func (h *Hub) probeLoop() {
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	inFlight := map[string]bool{}
	var fmu sync.Mutex
	for {
		select {
		case <-h.ctx.Done():
			return
		case <-t.C:
		}
		_, lc := h.client()
		if lc == nil {
			continue
		}
		ctx, cancel := context.WithTimeout(h.ctx, 3*time.Second)
		s, err := lc.Status(ctx)
		cancel()
		if err != nil || s.BackendState != "Running" {
			continue
		}
		for _, p := range s.Peer {
			if !isAppNode(p.HostName) || !p.Online {
				continue
			}
			info := h.peerInfo(s, p)
			if info.IP == "" {
				continue
			}
			fmu.Lock()
			busy := inFlight[info.IP]
			if !busy {
				inFlight[info.IP] = true
			}
			fmu.Unlock()
			if busy {
				continue
			}
			go func(ip string) {
				defer func() {
					fmu.Lock()
					delete(inFlight, ip)
					fmu.Unlock()
				}()
				presence, err := h.probe(ip)
				h.mu.Lock()
				prev := h.probes[ip]
				h.probes[ip] = &probeResult{ok: err == nil, presence: presence, at: time.Now()}
				changed := prev == nil || prev.ok != (err == nil) || !bytes.Equal(prev.presence, presence)
				h.mu.Unlock()
				if changed {
					h.poke()
				}
			}(info.IP)
		}
	}
}

// probe asks another Sightline node whether its app is up and what it shows as.
func (h *Hub) probe(ip string) (json.RawMessage, error) {
	srv, _ := h.client()
	if srv == nil {
		return nil, errors.New("not running")
	}
	ctx, cancel := context.WithTimeout(h.ctx, 4*time.Second)
	defer cancel()
	conn, err := srv.Dial(ctx, "tcp", net.JoinHostPort(ip, strconv.Itoa(AppPort)))
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(4 * time.Second))
	if err := writePreface(conn, kindProbe, []byte(`{}`)); err != nil {
		return nil, err
	}
	var n [4]byte
	if _, err := io.ReadFull(conn, n[:]); err != nil {
		return nil, err
	}
	size := binary.BigEndian.Uint32(n[:])
	if size > maxHello {
		return nil, errors.New("presence too large")
	}
	buf := make([]byte, size)
	if _, err := io.ReadFull(conn, buf); err != nil {
		return nil, err
	}
	if !json.Valid(buf) {
		return nil, errors.New("bad presence")
	}
	return buf, nil
}

func writePreface(w io.Writer, kind byte, hello []byte) error {
	if len(hello) > maxHello {
		return errors.New("hello too large")
	}
	buf := make([]byte, 0, len(magic)+3+len(hello))
	buf = append(buf, magic...)
	buf = append(buf, kind)
	buf = binary.BigEndian.AppendUint16(buf, uint16(len(hello)))
	buf = append(buf, hello...)
	_, err := w.Write(buf)
	return err
}

// ---------------------------------------------------------------- tailnet side

func (h *Hub) handleTailnetConn(conn net.Conn) {
	br := bufio.NewReaderSize(conn, 64<<10)
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	head := make([]byte, len(magic)+3)
	if _, err := io.ReadFull(br, head); err != nil || string(head[:len(magic)]) != magic {
		conn.Close()
		return
	}
	kind := head[len(magic)]
	size := int(binary.BigEndian.Uint16(head[len(magic)+1:]))
	if size > maxHello {
		conn.Close()
		return
	}
	hello := make([]byte, size)
	if _, err := io.ReadFull(br, hello); err != nil || !json.Valid(hello) {
		conn.Close()
		return
	}

	switch kind {
	case kindProbe:
		defer conn.Close()
		if h.subscribers() == 0 {
			return // the tunnel is up but no window is: not reachable for calls
		}
		h.mu.Lock()
		p := append([]byte(nil), h.presence...)
		h.mu.Unlock()
		out := binary.BigEndian.AppendUint32(nil, uint32(len(p)))
		conn.Write(append(out, p...))
	case kindCall:
		conn.SetDeadline(time.Time{})
		h.ring(conn, br, hello)
	default:
		conn.Close()
	}
}

func (h *Hub) whois(addr net.Addr) PeerInfo {
	host, _, _ := net.SplitHostPort(addr.String())
	info := PeerInfo{IP: host, Name: host, Host: host, Online: true}
	_, lc := h.client()
	if lc == nil {
		return info
	}
	ctx, cancel := context.WithTimeout(h.ctx, 3*time.Second)
	defer cancel()
	who, err := lc.WhoIs(ctx, addr.String())
	if err != nil || who == nil {
		return info
	}
	if who.Node != nil {
		info.ID = string(who.Node.StableID)
		if hi := who.Node.Hostinfo; hi.Valid() {
			info.Host = hi.Hostname()
			info.OS = hi.OS()
		}
		if info.Host == "" || info.Host == host {
			info.Host = who.Node.ComputedName
		}
		info.Name = strings.TrimPrefix(strings.ToLower(info.Host), HostPrefix)
		info.DNS = strings.TrimSuffix(who.Node.Name, ".")
	}
	if who.UserProfile != nil {
		info.User, info.Login, info.Pic = who.UserProfile.DisplayName, who.UserProfile.LoginName, who.UserProfile.ProfilePicURL
	}
	return info
}

// ring holds an incoming call until the UI answers, the caller hangs up or
// nobody picks up.
func (h *Hub) ring(conn net.Conn, br *bufio.Reader, hello []byte) {
	defer conn.Close()
	if h.subscribers() == 0 {
		conn.Write([]byte{answerNobody})
		return
	}
	p := &pendingCall{
		id:     randomID(),
		conn:   conn,
		br:     br,
		from:   h.whois(conn.RemoteAddr()),
		hello:  hello,
		peeked: make(chan error, 1),
		accept: make(chan *websocket.Conn),
		deny:   make(chan byte, 1),
		done:   make(chan struct{}),
	}
	h.mu.Lock()
	if len(h.pending) >= 8 {
		h.mu.Unlock()
		conn.Write([]byte{answerBusy})
		return
	}
	h.pending[p.id] = p
	h.mu.Unlock()
	defer close(p.done)

	// The caller sends nothing until it is accepted, so the first byte to show
	// up (or the read failing) tells us whether it is still there.
	go func() {
		_, err := br.Peek(1)
		p.peeked <- err
	}()

	h.broadcast(p.incomingEvent())
	log.Printf("incoming call %s from %s (%s)", p.id, p.from.Host, p.from.IP)

	finish := func(reason string) {
		h.mu.Lock()
		delete(h.pending, p.id)
		h.mu.Unlock()
		if reason != "" {
			msg, _ := json.Marshal(map[string]string{"t": "incoming-end", "id": p.id, "reason": reason})
			h.broadcast(msg)
		}
	}

	timer := time.NewTimer(ringTimeout)
	defer timer.Stop()
	select {
	case ws := <-p.accept:
		finish("answered")
		if _, err := conn.Write([]byte{answerAccept}); err != nil {
			ws.Close(websocket.StatusGoingAway, "caller left")
			return
		}
		h.pipe(h.ctx, ws, conn, br, p.peeked)
	case code := <-p.deny:
		finish("declined")
		conn.Write([]byte{code})
	case err := <-p.peeked:
		if err == nil {
			// Data before an answer breaks the protocol.
			finish("cancelled")
			return
		}
		finish("cancelled")
	case <-timer.C:
		finish("missed")
		conn.Write([]byte{answerNobody})
	case <-h.ctx.Done():
		finish("")
	}
}

func (p *pendingCall) incomingEvent() []byte {
	msg, _ := json.Marshal(map[string]any{"t": "incoming", "id": p.id, "from": p.from, "hello": p.hello})
	return msg
}

func randomID() string {
	var b [8]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// ---------------------------------------------------------------- pipe

// pipe carries whole messages both ways between the UI's WebSocket and the
// tailnet connection until either side ends. peeked, when not nil, reports
// the pending first read on br.
func (h *Hub) pipe(ctx context.Context, ws *websocket.Conn, conn net.Conn, br *bufio.Reader, peeked <-chan error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	errc := make(chan error, 2)
	go func() { errc <- h.wsToConn(ctx, ws, conn) }()
	go func() {
		if peeked != nil {
			if err := <-peeked; err != nil {
				errc <- err
				return
			}
		}
		errc <- connToWS(ctx, ws, br)
	}()
	err := <-errc
	cancel()
	conn.Close()
	reason := "peer left"
	if err != nil && !errors.Is(err, io.EOF) && websocket.CloseStatus(err) == -1 && !errors.Is(err, context.Canceled) {
		log.Printf("pipe ended: %v", err)
	}
	ws.Close(websocket.StatusNormalClosure, reason)
}

// paced writes b to conn no faster than the test throttle allows.
func (h *Hub) paced(ctx context.Context, conn net.Conn, b []byte) error {
	rate := h.throttle.Load()
	if rate <= 0 {
		_, err := conn.Write(b)
		return err
	}
	const slice = 20 * time.Millisecond
	for len(b) > 0 {
		rate = h.throttle.Load()
		n := len(b)
		if rate > 0 {
			n = min(n, max(256, int(rate*int64(slice)/int64(time.Second))))
		}
		if _, err := conn.Write(b[:n]); err != nil {
			return err
		}
		b = b[n:]
		if rate > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(int64(n) * int64(time.Second) / rate)):
			}
		}
	}
	return nil
}

func (h *Hub) wsToConn(ctx context.Context, ws *websocket.Conn, conn net.Conn) error {
	var buf bytes.Buffer
	var hdr [5]byte
	for {
		typ, r, err := ws.Reader(ctx)
		if err != nil {
			return err
		}
		buf.Reset()
		buf.Write(hdr[:]) // room for the header, filled in below
		if _, err := buf.ReadFrom(r); err != nil {
			return err
		}
		b := buf.Bytes()
		if typ == websocket.MessageText {
			b[0] = frameText
		} else {
			b[0] = frameBinary
		}
		binary.BigEndian.PutUint32(b[1:5], uint32(len(b)-5))
		if err := h.paced(ctx, conn, b); err != nil {
			return err
		}
		if buf.Cap() > 8<<20 {
			buf = bytes.Buffer{}
		}
	}
}

func connToWS(ctx context.Context, ws *websocket.Conn, br *bufio.Reader) error {
	var hdr [5]byte
	for {
		if _, err := io.ReadFull(br, hdr[:]); err != nil {
			return err
		}
		n := binary.BigEndian.Uint32(hdr[1:])
		if n > maxFrame {
			return errors.New("frame too large")
		}
		typ := websocket.MessageBinary
		if hdr[0] == frameText {
			typ = websocket.MessageText
		}
		w, err := ws.Writer(ctx, typ)
		if err != nil {
			return err
		}
		if _, err := io.CopyN(w, br, int64(n)); err != nil {
			w.Close()
			return err
		}
		if err := w.Close(); err != nil {
			return err
		}
	}
}

// ---------------------------------------------------------------- local API

func (h *Hub) guard(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		if host != "127.0.0.1" && host != "localhost" {
			http.Error(w, "wrong host", http.StatusMisdirectedRequest)
			return
		}
		tok := r.URL.Query().Get("token")
		if h.cfg.Token != "" && subtle.ConstantTimeCompare([]byte(tok), []byte(h.cfg.Token)) != 1 {
			http.Error(w, "bad token", http.StatusForbidden)
			return
		}
		next(w, r)
	}
}

func (h *Hub) upgrade(w http.ResponseWriter, r *http.Request) (*websocket.Conn, error) {
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		OriginPatterns:  []string{UIOrigin},
		CompressionMode: websocket.CompressionDisabled,
	})
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(maxFrame)
	return ws, nil
}

func (h *Hub) handleState(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(h.buildState())
}

type command struct {
	Cmd  string          `json:"cmd"`
	ID   string          `json:"id"`
	Data json.RawMessage `json:"data"`
	Kbps int64           `json:"kbps"`
}

// handleEvents is the UI's control channel: state and call events go out,
// commands come in.
func (h *Hub) handleEvents(w http.ResponseWriter, r *http.Request) {
	ws, err := h.upgrade(w, r)
	if err != nil {
		return
	}
	defer ws.CloseNow()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	ch := make(chan []byte, 64)
	h.mu.Lock()
	h.subs[ch] = struct{}{}
	last := h.lastState
	var ringing [][]byte
	for _, p := range h.pending {
		ringing = append(ringing, p.incomingEvent())
	}
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.subs, ch)
		h.mu.Unlock()
	}()

	go func() {
		defer cancel()
		for {
			_, data, err := ws.Read(ctx)
			if err != nil {
				return
			}
			var c command
			if json.Unmarshal(data, &c) == nil {
				h.runCommand(c)
			}
		}
	}()

	write := func(b []byte) error {
		wctx, wcancel := context.WithTimeout(ctx, 10*time.Second)
		defer wcancel()
		return ws.Write(wctx, websocket.MessageText, b)
	}
	if last == nil {
		last, _ = json.Marshal(h.buildState())
	}
	if write(last) != nil {
		return
	}
	for _, m := range ringing {
		if write(m) != nil {
			return
		}
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-h.ctx.Done():
			return
		case m := <-ch:
			if write(m) != nil {
				return
			}
		}
	}
}

func (h *Hub) runCommand(c command) {
	_, lc := h.client()
	ctx, cancel := context.WithTimeout(h.ctx, 10*time.Second)
	defer cancel()
	switch c.Cmd {
	case "login":
		if lc != nil {
			if err := lc.StartLoginInteractive(ctx); err != nil {
				log.Printf("login: %v", err)
			}
		}
		h.poke()
	case "logout":
		if lc != nil {
			if err := lc.Logout(ctx); err != nil {
				log.Printf("logout: %v", err)
			}
		}
		h.poke()
	case "presence":
		if len(c.Data) > 0 && len(c.Data) < maxHello && json.Valid(c.Data) {
			h.mu.Lock()
			h.presence = append(json.RawMessage(nil), c.Data...)
			h.mu.Unlock()
		}
	case "decline":
		h.mu.Lock()
		p := h.pending[c.ID]
		h.mu.Unlock()
		if p != nil {
			select {
			case p.deny <- answerDeny:
			default:
			}
		}
	case "refresh":
		h.poke()
	case "throttle":
		if h.cfg.ControlURL != "" { // tests only
			h.throttle.Store(c.Kbps * 125)
		}
	case "quit":
		go func() {
			h.Close()
			close(h.done)
		}()
	}
}

func sendJSON(ctx context.Context, ws *websocket.Conn, v any) error {
	b, _ := json.Marshal(v)
	wctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return ws.Write(wctx, websocket.MessageText, b)
}

// handlePeer places a call: /peer?to=<tailnet address>&hello=<json>.
func (h *Hub) handlePeer(w http.ResponseWriter, r *http.Request) {
	to := r.URL.Query().Get("to")
	hello := []byte(r.URL.Query().Get("hello"))
	if len(hello) == 0 || !json.Valid(hello) {
		hello = []byte(`{}`)
	}
	ws, err := h.upgrade(w, r)
	if err != nil {
		return
	}
	defer ws.CloseNow()
	ctx := r.Context()

	fail := func(code, msg string) {
		sendJSON(ctx, ws, map[string]string{"t": "_end", "code": code, "msg": msg})
		ws.Close(websocket.StatusNormalClosure, code)
	}
	srv, _ := h.client()
	if srv == nil || to == "" {
		fail("offline", "Tailscale is not connected yet.")
		return
	}
	dctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	conn, err := srv.Dial(dctx, "tcp", net.JoinHostPort(to, strconv.Itoa(AppPort)))
	cancel()
	if err != nil {
		fail("unreachable", "Could not reach that device. Is Sightline open there?")
		return
	}
	defer conn.Close()
	if err := writePreface(conn, kindCall, hello); err != nil {
		fail("unreachable", err.Error())
		return
	}
	if sendJSON(ctx, ws, map[string]string{"t": "_ringing"}) != nil {
		return
	}

	// From here the UI closing its socket hangs up, and the callee's answer
	// byte decides what happens next.
	pctx, pcancel := context.WithCancel(ctx)
	defer pcancel()
	errc := make(chan error, 2)
	go func() { errc <- h.wsToConn(pctx, ws, conn) }()
	go func() {
		br := bufio.NewReaderSize(conn, 64<<10)
		answer, err := br.ReadByte()
		if err != nil {
			sendJSON(pctx, ws, map[string]string{"t": "_end", "code": "unreachable", "msg": "The connection dropped before an answer."})
			errc <- err
			return
		}
		switch answer {
		case answerAccept:
			if err := sendJSON(pctx, ws, map[string]string{"t": "_accepted"}); err != nil {
				errc <- err
				return
			}
			errc <- connToWS(pctx, ws, br)
		case answerDeny:
			sendJSON(pctx, ws, map[string]string{"t": "_end", "code": "declined", "msg": "Declined."})
			errc <- io.EOF
		case answerBusy:
			sendJSON(pctx, ws, map[string]string{"t": "_end", "code": "busy", "msg": "That device is busy."})
			errc <- io.EOF
		default:
			sendJSON(pctx, ws, map[string]string{"t": "_end", "code": "missed", "msg": "No answer."})
			errc <- io.EOF
		}
	}()
	<-errc
	pcancel()
	conn.Close()
	ws.Close(websocket.StatusNormalClosure, "ended")
}

// handleAccept answers a ringing call: /accept?id=<call id>.
func (h *Hub) handleAccept(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	h.mu.Lock()
	p := h.pending[id]
	h.mu.Unlock()
	if p == nil {
		http.Error(w, "no such call", http.StatusGone)
		return
	}
	ws, err := h.upgrade(w, r)
	if err != nil {
		return
	}
	defer ws.CloseNow()
	if sendJSON(r.Context(), ws, map[string]string{"t": "_accepted"}) != nil {
		return
	}
	select {
	case p.accept <- ws:
		<-p.done
	case <-p.done:
		ws.Close(websocket.StatusGoingAway, "caller left")
	case <-time.After(5 * time.Second):
		ws.Close(websocket.StatusGoingAway, "too late")
	}
}
