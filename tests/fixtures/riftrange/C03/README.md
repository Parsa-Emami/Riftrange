# Synthetic C03 inputs

Repository-authored, Apache-2.0. The positive fixture checks a single local
health-observer plan for 900 seconds. Expect HTTP 200 and `plan_valid`.
The negative fixture changes only the capability. Expect HTTP 422 and
`capability_denied`. Both responses set `execution` to false. A second
JSON value, oversized body, duplicate field, provider or extra key is invalid.
The checker has no side effects, persistent state, or provisioning adapter.
