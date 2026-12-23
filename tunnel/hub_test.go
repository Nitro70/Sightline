package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/url"
	"testing"
	"time"

	"github.com/coder/websocket"
	"sightline/tunnel/internal/devnet"
)

type testNode struct {
	hub    *Hub
	events *websocket.Conn
	state  State
}

func startNode(t *testing.T, ctx context.Context, control, name string) *testNode {
	t.Helper()
	hub, err := NewHub(Config{Dir: t.TempDir(), Hostname: name, API: "127.0.0.1:0", Token: "tok", ControlURL: control})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(hub.Close)
	ws, _, err := websocket.Dial(ctx, "ws://"+hub.APIAddr()+"/events?token=tok", nil)
	if err != nil {
		t.Fatal(err)
	}
	ws.SetReadLimit(maxFrame)
	t.Cleanup(func() { ws.CloseNow() })
	return &testNode{hub: hub, events: ws}
}

// next reads control events until pred accepts one.
func (n *testNode) next(t *testing.T, ctx context.Context, what string, pred func(map[string]any, []byte) bool) {
	t.Helper()
	for {
		_, data, err := n.events.Read(ctx)
		if err != nil {
			t.Fatalf("waiting for %s: %v", what, err)
		}
		var m map[string]any
		json.Unmarshal(data, &m)
		if m["t"] == "state" {
			json.Unmarshal(data, &n.state)
		}
		if pred(m, data) {
			return
		}
	}
}

func TestTokenIsRequired(t *testing.T) {
	hub, err := NewHub(Config{Dir: t.TempDir(), Hostname: "x", API: "127.0.0.1:0", Token: "tok", ControlURL: "http://127.0.0.1:1"})
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := websocket.Dial(ctx, "ws://"+hub.APIAddr()+"/events?token=wrong", nil); err == nil {
		t.Fatal("a wrong token was accepted")
	}
	if _, _, err := websocket.Dial(ctx, "ws://"+hub.APIAddr()+"/events", nil); err == nil {
		t.Fatal("a missing token was accepted")
	}
}

func TestNodeName(t *testing.T) {
	for in, want := range map[string]string{"Studio": "sightline-studio", "My PC_2": "sightline-my-pc-2", "": "sightline-pc", "--": "sightline-pc"} {
		if got := nodeName(in); got != want {
			t.Errorf("nodeName(%q) = %q, want %q", in, got, want)
		}
	}
}

// TestCallOverTailnet joins two tunnels to a loopback tailnet and runs the
// whole call path: presence, ring, accept, messages both ways, hang-up,
// decline.
func TestCallOverTailnet(t *testing.T) {
	control, err := devnet.Start("127.0.0.1:0", nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()

	a := startNode(t, ctx, control, "Alpha")
	b := startNode(t, ctx, control, "Bravo")

	presence := func(n *testNode, name string) {
		cmd := fmt.Sprintf(`{"cmd":"presence","data":{"name":%q}}`, name)
		if err := n.events.Write(ctx, websocket.MessageText, []byte(cmd)); err != nil {
			t.Fatal(err)
		}
	}
	presence(a, "Alice")
	presence(b, "Bob")

	// Each side must come up, see the other and learn its presence by probing.
	a.next(t, ctx, "alpha to see bravo", func(m map[string]any, _ []byte) bool {
		return a.state.Backend == "Running" && len(a.state.Peers) == 1 && a.state.Peers[0].Reachable
	})
	if got := string(a.state.Peers[0].Presence); got != `{"name":"Bob"}` {
		t.Fatalf("presence of bravo = %s", got)
	}
	if a.state.Peers[0].Name != "bravo" || a.state.Self == nil || a.state.Self.Host != "sightline-alpha" {
		t.Fatalf("unexpected names: peer %+v self %+v", a.state.Peers[0], a.state.Self)
	}
	b.next(t, ctx, "bravo to come up", func(m map[string]any, _ []byte) bool { return b.state.Backend == "Running" })
	bravoIP := a.state.Peers[0].IP

	dial := func(hello string) *websocket.Conn {
		u := "ws://" + a.hub.APIAddr() + "/peer?token=tok&to=" + bravoIP + "&hello=" + url.QueryEscape(hello)
		ws, _, err := websocket.Dial(ctx, u, nil)
		if err != nil {
			t.Fatal(err)
		}
		ws.SetReadLimit(maxFrame)
		return ws
	}
	expect := func(ws *websocket.Conn, want string) map[string]any {
		t.Helper()
		_, data, err := ws.Read(ctx)
		if err != nil {
			t.Fatalf("waiting for %s: %v", want, err)
		}
		var m map[string]any
		json.Unmarshal(data, &m)
		if m["t"] != want {
			t.Fatalf("got %s, want %s", data, want)
		}
		return m
	}

	// 1. A call that is declined.
	call := dial(`{"name":"Alice"}`)
	expect(call, "_ringing")
	var callID string
	b.next(t, ctx, "incoming call", func(m map[string]any, data []byte) bool {
		if m["t"] != "incoming" {
			return false
		}
		callID, _ = m["id"].(string)
		from, _ := m["from"].(map[string]any)
		if from["host"] != "sightline-alpha" {
			t.Fatalf("caller identity: %s", data)
		}
		if hello, _ := m["hello"].(map[string]any); hello["name"] != "Alice" {
			t.Fatalf("caller hello: %s", data)
		}
		return true
	})
	b.events.Write(ctx, websocket.MessageText, []byte(fmt.Sprintf(`{"cmd":"decline","id":%q}`, callID)))
	if m := expect(call, "_end"); m["code"] != "declined" {
		t.Fatalf("decline came back as %v", m)
	}
	call.CloseNow()

	// 2. A call the caller abandons while it rings.
	call = dial(`{}`)
	expect(call, "_ringing")
	b.next(t, ctx, "second incoming call", func(m map[string]any, _ []byte) bool { return m["t"] == "incoming" })
	call.Close(websocket.StatusNormalClosure, "changed my mind")
	b.next(t, ctx, "the call to be cancelled", func(m map[string]any, _ []byte) bool {
		return m["t"] == "incoming-end" && m["reason"] == "cancelled"
	})

	// 3. A call that is answered, with traffic both ways.
	call = dial(`{"name":"Alice"}`)
	expect(call, "_ringing")
	b.next(t, ctx, "third incoming call", func(m map[string]any, _ []byte) bool {
		if m["t"] == "incoming" {
			callID, _ = m["id"].(string)
			return true
		}
		return false
	})
	answer, _, err := websocket.Dial(ctx, "ws://"+b.hub.APIAddr()+"/accept?token=tok&id="+callID, nil)
	if err != nil {
		t.Fatal(err)
	}
	answer.SetReadLimit(maxFrame)
	expect(answer, "_accepted")
	expect(call, "_accepted")

	big := make([]byte, 3<<20)
	rand.Read(big)
	go func() {
		call.Write(ctx, websocket.MessageText, []byte(`{"t":"hello","from":"alice"}`))
		for i := 0; i < 20; i++ {
			call.Write(ctx, websocket.MessageBinary, big[:len(big)-i])
		}
	}()
	typ, data, err := answer.Read(ctx)
	if err != nil || typ != websocket.MessageText || string(data) != `{"t":"hello","from":"alice"}` {
		t.Fatalf("text message arrived as %v %q %v", typ, data, err)
	}
	for i := 0; i < 20; i++ {
		typ, data, err = answer.Read(ctx)
		if err != nil || typ != websocket.MessageBinary || !bytes.Equal(data, big[:len(big)-i]) {
			t.Fatalf("binary message %d arrived damaged (%v, %d bytes, %v)", i, typ, len(data), err)
		}
	}
	// And the other way, small messages in order.
	go func() {
		for i := 0; i < 500; i++ {
			answer.Write(ctx, websocket.MessageBinary, []byte{byte(i), byte(i >> 8)})
		}
	}()
	for i := 0; i < 500; i++ {
		_, data, err = call.Read(ctx)
		if err != nil || len(data) != 2 || int(data[0])|int(data[1])<<8 != i {
			t.Fatalf("message %d out of order: %v %v", i, data, err)
		}
	}

	// Hanging up on one side ends the other.
	call.Close(websocket.StatusNormalClosure, "bye")
	if _, _, err := answer.Read(ctx); err == nil {
		t.Fatal("the callee kept its connection after the caller hung up")
	}

	// 4. Calling an address nobody answers on fails cleanly.
	u := "ws://" + a.hub.APIAddr() + "/peer?token=tok&to=100.127.255.254"
	dead, _, err := websocket.Dial(ctx, u, nil)
	if err != nil {
		t.Fatal(err)
	}
	if m := expect(dead, "_end"); m["code"] != "unreachable" {
		t.Fatalf("dead address came back as %v", m)
	}
}
