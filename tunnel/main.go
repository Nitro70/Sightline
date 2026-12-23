// sightline-tunnel is the network half of Sightline. It embeds a Tailscale
// node (tsnet) and exposes a small loopback API that the app's UI talks to:
// status and sign-in, presence of other Sightline nodes, and a message pipe
// to a peer over the tailnet.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"time"
)

// Version is the tunnel protocol and build version, stamped at build time.
var Version = "dev"

func main() {
	var cfg Config
	flag.StringVar(&cfg.Dir, "dir", "", "state directory (required)")
	flag.StringVar(&cfg.Hostname, "hostname", "", "tailnet hostname, without the sightline- prefix")
	flag.StringVar(&cfg.API, "api", "127.0.0.1:0", "loopback address for the local API")
	flag.StringVar(&cfg.Token, "token", "", "token every local API request must carry")
	flag.StringVar(&cfg.ControlURL, "control-url", "", "alternative coordination server (development and tests)")
	flag.BoolVar(&cfg.Verbose, "verbose", false, "log the Tailscale engine output too")
	flag.BoolVar(&cfg.WatchStdin, "watch-stdin", false, "exit when stdin closes (the app holds the other end)")
	flag.Parse()

	if cfg.Dir == "" {
		fmt.Fprintln(os.Stderr, "sightline-tunnel: --dir is required")
		os.Exit(2)
	}
	if err := os.MkdirAll(cfg.Dir, 0o700); err != nil {
		fmt.Fprintln(os.Stderr, "sightline-tunnel:", err)
		os.Exit(1)
	}
	if cfg.Hostname == "" {
		h, _ := os.Hostname()
		cfg.Hostname = h
	}
	cfg.AuthKey = os.Getenv("SIGHTLINE_AUTHKEY")

	logFile := openLog(filepath.Join(cfg.Dir, "tunnel.log"))
	if logFile != nil {
		defer logFile.Close()
		log.SetOutput(logFile)
	} else {
		log.SetOutput(io.Discard)
	}
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	log.Printf("sightline-tunnel %s starting, api %s", Version, cfg.API)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()

	hub, err := NewHub(cfg)
	if err != nil {
		log.Printf("start failed: %v", err)
		fmt.Fprintln(os.Stderr, "sightline-tunnel:", err)
		os.Exit(1)
	}

	if cfg.WatchStdin {
		go func() {
			io.Copy(io.Discard, os.Stdin)
			log.Printf("stdin closed, the app is gone: shutting down")
			stop()
		}()
	}

	// One line on stdout tells the app the API is ready.
	fmt.Printf("{\"api\":%q,\"version\":%q}\n", hub.APIAddr(), Version)

	select {
	case <-ctx.Done():
	case <-hub.Done():
	}
	done := make(chan struct{})
	go func() { hub.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(4 * time.Second):
	}
	log.Printf("stopped")
}

// openLog opens the log file, starting over when it has grown large.
func openLog(path string) *os.File {
	if st, err := os.Stat(path); err == nil && st.Size() > 4<<20 {
		os.Remove(path + ".old")
		os.Rename(path, path+".old")
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return nil
	}
	return f
}

// nodeName turns a machine name into the tailnet hostname of its Sightline node.
func nodeName(machine string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(machine) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == '-' || r == '_' || r == ' ' || r == '.':
			b.WriteRune('-')
		}
	}
	name := strings.Trim(b.String(), "-")
	if name == "" {
		name = "pc"
	}
	if len(name) > 40 {
		name = name[:40]
	}
	return HostPrefix + name
}
