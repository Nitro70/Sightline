// devcontrol runs the loopback test tailnet from internal/devnet as a
// process, for end-to-end tests that start real Sightline windows.
package main

import (
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"

	"sightline/tunnel/internal/devnet"
	"tailscale.com/types/logger"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:0", "address for the coordination server")
	verbose := flag.Bool("verbose", false, "log control traffic")
	flag.Parse()

	logf := logger.Discard
	if *verbose {
		logf = log.Printf
	}
	url, err := devnet.Start(*addr, logf)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Printf("{\"control\":%q}\n", url)

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt)
	<-sig
}
