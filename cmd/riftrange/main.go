// SPDX-License-Identifier: Apache-2.0
// This engine checks a synthetic plan. It owns no execution or storage provider.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

type plan struct {
	Version    int
	Template   string
	Capability string
	TTL        int
}

func reject(p plan) string {
	switch {
	case p.Version != 1:
		return "unsupported_version"
	case p.Template != "template-harmless-v1":
		return "unsupported_template"
	case p.Capability != "observe-health":
		return "capability_denied"
	case p.TTL < 1 || p.TTL > 1800:
		return "invalid_ttl"
	}
	return ""
}

// Decode a single flat object, rejecting duplicate, aliased and unknown keys.
func readPlan(src io.Reader) (plan, bool) {
	var p plan
	d := json.NewDecoder(src)
	fields := map[string]any{"schema_version": &p.Version, "template": &p.Template, "capability": &p.Capability, "ttl_seconds": &p.TTL}
	if tok, err := d.Token(); err != nil || tok != json.Delim('{') {
		return p, false
	}
	for d.More() {
		key, err := d.Token()
		name, ok := key.(string)
		if err != nil || !ok || fields[name] == nil || d.Decode(fields[name]) != nil {
			return p, false
		}
		delete(fields, name)
	}
	if tok, err := d.Token(); err != nil || tok != json.Delim('}') || len(fields) != 0 {
		return p, false
	}
	_, err := d.Token()
	return p, err == io.EOF
}

func handler(authority string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		send := func(code int, status string) {
			w.WriteHeader(code)
			json.NewEncoder(w).Encode(map[string]any{"service": "riftrange", "version": "0.0.1", "status": status, "execution": false})
		}
		if r.Host != authority || r.Header.Get("Origin") != "" {
			send(403, "invalid_authority")
			return
		}
		switch r.RequestURI {
		case "/api/v1/health":
			if r.Method != http.MethodGet {
				send(405, "method_not_allowed")
				return
			}
			send(200, "ok")
		case "/api/v1/plan/check":
			if r.Method != http.MethodPost {
				send(405, "method_not_allowed")
				return
			}
			if r.Header.Get("Content-Type") != "application/json" {
				send(415, "json_required")
				return
			}
			p, ok := readPlan(http.MaxBytesReader(w, r.Body, 2048))
			if !ok {
				send(400, "invalid_plan")
				return
			}
			if reason := reject(p); reason != "" {
				send(422, reason)
				return
			}
			send(200, "plan_valid")
		default:
			send(404, "not_found")
		}
	})
}

func run() error {
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer cancel()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer listener.Close()
	server := &http.Server{Handler: handler(listener.Addr().String()), ReadHeaderTimeout: 2 * time.Second, ReadTimeout: 3 * time.Second, WriteTimeout: 3 * time.Second, IdleTimeout: 5 * time.Second, MaxHeaderBytes: 8192}
	// Parent pipe closure also cleans up the child after an ungraceful supervisor exit.
	go func() { _, _ = io.Copy(io.Discard, os.Stdin); cancel() }()
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	fmt.Println(listener.Addr().(*net.TCPAddr).Port)
	select {
	case err := <-done:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	case <-ctx.Done():
		limit, stop := context.WithTimeout(context.Background(), 2*time.Second)
		defer stop()
		return server.Shutdown(limit)
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
