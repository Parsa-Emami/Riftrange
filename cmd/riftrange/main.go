package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	engineVersion = "0.0.1"
	apiVersion    = "v1"
	podmanVersion = "6.2.1"
	maxPlanBytes  = 64 * 1024
)

var planNamePattern = regexp.MustCompile("^[a-z0-9][a-z0-9-]{0,47}$")
var nodeIDPattern = regexp.MustCompile("^[a-z0-9][a-z0-9-]{0,31}$")

type providerInfo struct {
	Name           string `json:"name"`
	Version        string `json:"version"`
	Rootless       bool   `json:"rootless"`
	NetworkBackend string `json:"network_backend"`
}

type statusResponse struct {
	SchemaVersion int          `json:"schema_version"`
	Status        string       `json:"status"`
	Service       string       `json:"service"`
	Version       string       `json:"version"`
	APIVersion    string       `json:"api_version"`
	Provider      providerInfo `json:"provider"`
}

type planNode struct {
	ID   string `json:"id"`
	Role string `json:"role"`
}

type networkPolicy struct {
	DefaultEgress       string   `json:"default_egress"`
	AllowedDestinations []string `json:"allowed_destinations"`
}

type labPlan struct {
	SchemaVersion int           `json:"schema_version"`
	Name          string        `json:"name"`
	TTLSeconds    int           `json:"ttl_seconds"`
	Nodes         []planNode    `json:"nodes"`
	NetworkPolicy networkPolicy `json:"network_policy"`
	Capabilities  []string      `json:"capabilities"`
	HostMounts    []string      `json:"host_mounts,omitempty"`
}

type apiError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type validationResponse struct {
	SchemaVersion    int       `json:"schema_version"`
	Accepted         bool      `json:"accepted"`
	ExecutionStarted bool      `json:"execution_started"`
	PlanDigest       string    `json:"plan_digest,omitempty"`
	Capabilities     []string  `json:"capabilities,omitempty"`
	Error            *apiError `json:"error,omitempty"`
}

type validationFailure struct {
	code       string
	message    string
	httpStatus int
}

func (e *validationFailure) Error() string { return e.message }

func runPodman(ctx context.Context, args ...string) (string, error) {
	binary := os.Getenv("RIFTRANGE_PODMAN")
	if binary == "" {
		binary = "podman"
	}
	command := exec.CommandContext(ctx, binary, args...)
	output, err := command.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("podman %s failed: %s: %w", strings.Join(args, " "), strings.TrimSpace(string(output)), err)
	}
	return strings.TrimSpace(string(output)), nil
}

func inspectProvider(ctx context.Context) (providerInfo, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	version, err := runPodman(ctx, "--version")
	if err != nil {
		return providerInfo{}, err
	}
	if version != "podman version "+podmanVersion {
		return providerInfo{}, fmt.Errorf("unsupported provider version %q; expected podman version %s", version, podmanVersion)
	}
	rootless, err := runPodman(ctx, "info", "--format", "{{.Host.Security.Rootless}}")
	if err != nil {
		return providerInfo{}, err
	}
	if rootless != "true" {
		return providerInfo{}, errors.New("Podman must report Rootless=true")
	}
	network, err := runPodman(ctx, "info", "--format", "{{.Host.NetworkBackend}}")
	if err != nil {
		return providerInfo{}, err
	}
	if network != "netavark" {
		return providerInfo{}, fmt.Errorf("unsupported Podman network backend %q; expected netavark", network)
	}
	return providerInfo{Name: "podman", Version: podmanVersion, Rootless: true, NetworkBackend: network}, nil
}

func validatePlan(raw []byte) (validationResponse, *validationFailure) {
	if len(raw) == 0 || len(raw) > maxPlanBytes {
		return validationResponse{}, &validationFailure{code: "INVALID_PLAN", message: "Plan body must be between 1 byte and 64 KiB.", httpStatus: http.StatusBadRequest}
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	var plan labPlan
	if err := decoder.Decode(&plan); err != nil {
		return validationResponse{}, &validationFailure{code: "INVALID_PLAN", message: "Plan JSON is malformed or contains unsupported fields.", httpStatus: http.StatusBadRequest}
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		return validationResponse{}, &validationFailure{code: "INVALID_PLAN", message: "Plan must contain exactly one JSON object.", httpStatus: http.StatusBadRequest}
	}
	if len(plan.HostMounts) > 0 {
		return validationResponse{}, &validationFailure{code: "REJECT_HOST_MOUNT", message: "Host filesystem mounts are not allowed.", httpStatus: http.StatusUnprocessableEntity}
	}
	if plan.NetworkPolicy.DefaultEgress != "deny" || len(plan.NetworkPolicy.AllowedDestinations) != 0 {
		return validationResponse{}, &validationFailure{code: "REJECT_EGRESS", message: "The reference workflow requires default-deny networking and no allowed destinations.", httpStatus: http.StatusUnprocessableEntity}
	}
	if plan.SchemaVersion != 1 || !planNamePattern.MatchString(plan.Name) || plan.TTLSeconds < 60 || plan.TTLSeconds > 1800 || len(plan.Nodes) < 1 || len(plan.Nodes) > 3 {
		return validationResponse{}, &validationFailure{code: "INVALID_PLAN", message: "Plan schema, name, TTL or node count is outside the supported contract.", httpStatus: http.StatusUnprocessableEntity}
	}
	seenNodes := map[string]bool{}
	for _, node := range plan.Nodes {
		if !nodeIDPattern.MatchString(node.ID) || node.Role != "observer" || seenNodes[node.ID] {
			return validationResponse{}, &validationFailure{code: "INVALID_PLAN", message: "Each node must have a unique valid ID and the observer role.", httpStatus: http.StatusUnprocessableEntity}
		}
		seenNodes[node.ID] = true
	}
	if len(plan.Capabilities) != 1 {
		return validationResponse{}, &validationFailure{code: "REJECT_CAPABILITY", message: "Exactly the health.observe capability is allowed in C03.", httpStatus: http.StatusUnprocessableEntity}
	}
	for _, capability := range plan.Capabilities {
		if capability != "health.observe" {
			return validationResponse{}, &validationFailure{code: "REJECT_CAPABILITY", message: "Unsupported capability: " + capability, httpStatus: http.StatusUnprocessableEntity}
		}
	}
	canonical := plan
	canonical.Nodes = append([]planNode(nil), plan.Nodes...)
	canonical.Capabilities = append([]string(nil), plan.Capabilities...)
	canonical.NetworkPolicy.AllowedDestinations = append([]string(nil), plan.NetworkPolicy.AllowedDestinations...)
	sort.Slice(canonical.Nodes, func(i, j int) bool { return canonical.Nodes[i].ID < canonical.Nodes[j].ID })
	sort.Strings(canonical.Capabilities)
	sort.Strings(canonical.NetworkPolicy.AllowedDestinations)
	encoded, err := json.Marshal(canonical)
	if err != nil {
		return validationResponse{}, &validationFailure{code: "INVALID_PLAN", message: "Plan could not be canonicalized.", httpStatus: http.StatusUnprocessableEntity}
	}
	digest := sha256.Sum256(encoded)
	capabilities := append([]string(nil), plan.Capabilities...)
	sort.Strings(capabilities)
	return validationResponse{SchemaVersion: 1, Accepted: true, ExecutionStarted: false, PlanDigest: "sha256:" + hex.EncodeToString(digest[:]), Capabilities: capabilities}, nil
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func isLoopbackRequest(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func localHostHeader(value string) bool {
	host := value
	if parsed, _, err := net.SplitHostPort(value); err == nil {
		host = parsed
	}
	host = strings.Trim(host, "[]")
	return host == "127.0.0.1" || host == "::1" || strings.EqualFold(host, "localhost")
}

func newHandler(provider providerInfo) http.Handler {
	mux := http.NewServeMux()
	status := statusResponse{SchemaVersion: 1, Status: "ready", Service: "riftrange-engine", Version: engineVersion, APIVersion: apiVersion, Provider: provider}
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method_not_allowed"})
			return
		}
		writeJSON(w, http.StatusOK, status)
	})
	mux.HandleFunc("/api/v1/status", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method_not_allowed"})
			return
		}
		writeJSON(w, http.StatusOK, status)
	})
	mux.HandleFunc("/api/v1/version", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method_not_allowed"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"schema_version": 1, "version": engineVersion, "api_version": apiVersion, "provider": provider})
	})
	mux.HandleFunc("/api/v1/plans/validate", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method_not_allowed"})
			return
		}
		if !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "application/json") {
			writeJSON(w, http.StatusUnsupportedMediaType, validationResponse{SchemaVersion: 1, Accepted: false, ExecutionStarted: false, Error: &apiError{Code: "INVALID_PLAN", Message: "Content-Type must be application/json."}})
			return
		}
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxPlanBytes))
		if err != nil {
			writeJSON(w, http.StatusRequestEntityTooLarge, validationResponse{SchemaVersion: 1, Accepted: false, ExecutionStarted: false, Error: &apiError{Code: "INVALID_PLAN", Message: "Plan body exceeds 64 KiB."}})
			return
		}
		result, failure := validatePlan(raw)
		if failure != nil {
			writeJSON(w, failure.httpStatus, validationResponse{SchemaVersion: 1, Accepted: false, ExecutionStarted: false, Error: &apiError{Code: failure.code, Message: failure.message}})
			return
		}
		writeJSON(w, http.StatusOK, result)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackRequest(r) || !localHostHeader(r.Host) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "loopback_only"})
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func run() int {
	if len(os.Args) == 2 && os.Args[1] == "--version" {
		fmt.Println("riftrange-engine " + engineVersion)
		return 0
	}
	if len(os.Args) < 2 || os.Args[1] != "serve" {
		fmt.Fprintln(os.Stderr, "Usage: riftrange-engine serve [--host 127.0.0.1] [--port 4174] | --version")
		return 2
	}
	flags := flag.NewFlagSet("serve", flag.ContinueOnError)
	host := flags.String("host", "127.0.0.1", "loopback bind address")
	port := flags.Int("port", 4174, "loopback port")
	if err := flags.Parse(os.Args[2:]); err != nil {
		return 2
	}
	ip := net.ParseIP(*host)
	if ip == nil || !ip.IsLoopback() || *port < 1 || *port > 65535 {
		fmt.Fprintln(os.Stderr, "Engine must bind to a valid loopback address and port.")
		return 2
	}
	provider, err := inspectProvider(context.Background())
	if err != nil {
		fmt.Fprintln(os.Stderr, "Provider preflight failed: "+err.Error())
		return 1
	}
	server := &http.Server{
		Addr: net.JoinHostPort(*host, strconv.Itoa(*port)), Handler: newHandler(provider),
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second,
		WriteTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 * 1024,
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	log.Printf("RiftRange engine %s listening on %s; provider=%s rootless=%t network=%s; validation-only", engineVersion, server.Addr, provider.Version, provider.Rootless, provider.NetworkBackend)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintln(os.Stderr, err.Error())
		return 1
	}
	return 0
}

func main() { os.Exit(run()) }
