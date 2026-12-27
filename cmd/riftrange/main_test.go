// SPDX-License-Identifier: Apache-2.0
package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestOfflinePlan(t *testing.T) {
	fixture := func(name string) string {
		b, err := os.ReadFile("../../tests/fixtures/riftrange/C03/" + name + ".json")
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(b))
	}
	good := fixture("positive")
	for _, tc := range []struct {
		body   string
		code   int
		status string
	}{
		{good, 200, "plan_valid"},
		{fixture("negative"), 422, "capability_denied"},
		{strings.Replace(good, ":1,", ":2,", 1), 422, "unsupported_version"},
		{strings.Replace(good, "harmless", "unknown", 1), 422, "unsupported_template"},
		{strings.Replace(good, "900", "1801", 1), 422, "invalid_ttl"},
		{strings.Replace(good, "900", "0", 1), 422, "invalid_ttl"},
		{good + "{}", 400, "invalid_plan"},
		{good + strings.Repeat(" ", 2048), 400, "invalid_plan"},
		{good[:len(good)-1] + ",\"ttl_seconds\":1}", 400, "invalid_plan"},
		{good[:len(good)-1] + ",\"provider\":true}", 400, "invalid_plan"},
		{strings.Replace(good, "template", "Template", 1), 400, "invalid_plan"},
		{"{}", 400, "invalid_plan"},
		{"{", 400, "invalid_plan"},
	} {
		req := httptest.NewRequest("POST", "/api/v1/plan/check", strings.NewReader(tc.body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handler(req.Host).ServeHTTP(rec, req)
		var got map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || got["status"] != tc.status || got["execution"] != false || rec.Code != tc.code {
			t.Errorf("want %d %s, got %d %s", tc.code, tc.status, rec.Code, rec.Body)
		}
	}
}

func TestBoundary(t *testing.T) {
	for _, tc := range []struct {
		method, path, host, origin string
		code                       int
	}{
		{"GET", "/api/v1/health", "127.0.0.1:1", "", 200},
		{"GET", "/api/v1/health", "outside.invalid", "", 403},
		{"GET", "/api/v1/health", "127.0.0.1:1", "http://localhost", 403},
		{"POST", "/api/v1/plan/check", "127.0.0.1:1", "", 415},
		{"GET", "/api/v1/plan/check", "127.0.0.1:1", "", 405},
		{"POST", "/api/v1/run", "127.0.0.1:1", "", 404},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		req.Host = tc.host
		req.Header.Set("Origin", tc.origin)
		rec := httptest.NewRecorder()
		handler("127.0.0.1:1").ServeHTTP(rec, req)
		if rec.Code != tc.code {
			t.Errorf("%+v: got %d", tc, rec.Code)
		}
	}
}
