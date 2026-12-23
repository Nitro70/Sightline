// Package devnet runs a throwaway Tailscale coordination server with its own
// DERP relay and STUN server on loopback, so two Sightline tunnels on one
// machine can form a real tailnet without an account. Tests and development
// only.
package devnet

import (
	"crypto/tls"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"

	"tailscale.com/derp/derpserver"
	"tailscale.com/net/stun/stuntest"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
	"tailscale.com/types/nettype"
)

// fakeTB lets the STUN test helper run outside "go test".
type fakeTB struct{ testing.TB }

func (fakeTB) Helper()                           {}
func (fakeTB) Logf(format string, args ...any)   {}
func (fakeTB) Fatalf(format string, args ...any) { log.Fatalf(format, args...) }
func (fakeTB) Fatal(args ...any)                 { log.Fatal(args...) }
func (fakeTB) Cleanup(func())                    {}

// Start brings the test network up and returns the control URL to hand to
// each tunnel. It lives until the process exits.
func Start(addr string, logf logger.Logf) (string, error) {
	if logf == nil {
		logf = logger.Discard
	}
	derp := derpserver.New(key.NewNode(), logf)
	derpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	derpHTTP := httptest.NewUnstartedServer(derpserver.Handler(derp))
	derpHTTP.Listener.Close()
	derpHTTP.Listener = derpLn
	derpHTTP.Config.ErrorLog = logger.StdLogger(logf)
	derpHTTP.Config.TLSNextProto = make(map[string]func(*http.Server, *tls.Conn, http.Handler))
	derpHTTP.StartTLS()

	stunAddr, _ := stuntest.ServeWithPacketListener(fakeTB{}, nettype.Std{})

	control := &testcontrol.Server{
		DERPMap: &tailcfg.DERPMap{
			Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
				1: {
					RegionID:   1,
					RegionCode: "test",
					Nodes: []*tailcfg.DERPNode{{
						Name:             "t1",
						RegionID:         1,
						HostName:         "127.0.0.1",
						IPv4:             "127.0.0.1",
						IPv6:             "none",
						STUNPort:         stunAddr.Port,
						DERPPort:         derpLn.Addr().(*net.TCPAddr).Port,
						InsecureForTests: true,
						STUNTestIP:       "127.0.0.1",
					}},
				},
			},
		},
		DNSConfig:      &tailcfg.DNSConfig{Proxied: true},
		MagicDNSDomain: "sightline-test.ts.net",
		AllOnline:      true,
		Logf:           logf,
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return "", err
	}
	control.ExplicitBaseURL = "http://" + ln.Addr().String()
	go http.Serve(ln, control)
	return control.ExplicitBaseURL, nil
}
