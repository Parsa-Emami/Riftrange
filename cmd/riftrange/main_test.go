package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	path := filepath.Join("..", "..", "tests", "fixtures", "riftrange", "C03", name)
	data, err := os.ReadFile(path)
	if err != nil { t.Fatal(err) }
	return data
}

func TestReferencePlanAcceptedWithoutExecution(t *testing.T) {
	result, failure := validatePlan(fixture(t, "positive.json"))
	if failure != nil { t.Fatal(failure) }
	if !result.Accepted || result.ExecutionStarted || len(result.PlanDigest) != 71 {
		t.Fatalf("unexpected validation result: %#v", result)
	}
}

func TestNegativePlansAreRejectedByTypedCode(t *testing.T) {
	cases := []struct{name, code string}{
		{"negative-unknown-capability.json", "REJECT_CAPABILITY"},
		{"negative-host-mount.json", "REJECT_HOST_MOUNT"},
		{"negative-egress.json", "REJECT_EGRESS"},
		{"negative-malformed.json", "INVALID_PLAN"},
	}
	for _, item := range cases {
		t.Run(item.name, func(t *testing.T) {
			_, failure := validatePlan(fixture(t, item.name))
			if failure == nil || failure.code != item.code {
				t.Fatalf("expected %s, got %#v", item.code, failure)
			}
		})
	}
}

func TestUnknownFieldsAndTrailingJSONFailClosed(t *testing.T) {
	_, failure := validatePlan([]byte(`{"schema_version":1,"unexpected":true}`))
	if failure == nil || failure.code != "INVALID_PLAN" { t.Fatalf("unexpected result: %#v", failure) }
	_, failure = validatePlan(append(fixture(t, "positive.json"), []byte("{}")...))
	if failure == nil || failure.code != "INVALID_PLAN" { t.Fatalf("unexpected trailing JSON result: %#v", failure) }
}

func TestHandlerIsLoopbackOnlyAndExposesTypedStatus(t *testing.T) {
	provider := providerInfo{Name: "podman", Version: podmanVersion, Rootless: true, NetworkBackend: "netavark"}
	handler := newHandler(provider)
	request := httptest.NewRequest(http.MethodGet, "/api/v1/status", nil)
	request.RemoteAddr = "127.0.0.1:12345"
	request.Host = "127.0.0.1:4174"
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK { t.Fatalf("status: %d", response.Code) }
	var status statusResponse
	if err := json.Unmarshal(response.Body.Bytes(), &status); err != nil { t.Fatal(err) }
	if status.Provider.Name != "podman" || !status.Provider.Rootless || status.Provider.NetworkBackend != "netavark" {
		t.Fatalf("unexpected status: %#v", status)
	}
	request = httptest.NewRequest(http.MethodGet, "/healthz", nil)
	request.RemoteAddr = "192.0.2.4:12345"
	request.Host = "127.0.0.1:4174"
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusForbidden { t.Fatalf("non-loopback request returned %d", response.Code) }
}

func TestPlanValidationEndpointReturnsNoExecutionClaim(t *testing.T) {
	provider := providerInfo{Name: "podman", Version: podmanVersion, Rootless: true, NetworkBackend: "netavark"}
	request := httptest.NewRequest(http.MethodPost, "/api/v1/plans/validate", bytes.NewReader(fixture(t, "positive.json")))
	request.RemoteAddr = "127.0.0.1:12345"
	request.Host = "127.0.0.1:4174"
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	newHandler(provider).ServeHTTP(response, request)
	if response.Code != http.StatusOK { t.Fatalf("validation returned %d: %s", response.Code, response.Body.String()) }
	var result validationResponse
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil { t.Fatal(err) }
	if !result.Accepted || result.ExecutionStarted { t.Fatalf("unexpected result: %#v", result) }
}
