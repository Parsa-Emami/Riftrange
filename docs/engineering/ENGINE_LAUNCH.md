# Local plan checker

Install the [C02 toolchain](toolchain-lock.json) on Linux x86_64. Check
`go version` for Go 1.27.4 and use Node 24.19 or a later Node 24 release.
Use the lockfile with bundled npm. This slice uses the Go standard library,
so there are no external modules to record in go.sum. Existing web dependencies
and package-lock.json are unchanged.

Run `npm run setup`, then `npm start`. Visit http://127.0.0.1:4173 and select
**Check plan**. A duration of 900 seconds passes. Enter 1801 to see the limit.
No second terminal is needed. The request contains the fixed template,
the health observation capability, its version and the duration. Imported
preview documents stay in the tab. The engine never executes a plan.

The server listens only on IPv4 loopback. The supervisor launches the checked
binary on a kernel-assigned port and verifies its version and scope before
opening the browser port. `GET /api/v1/health` returns the live service version.
`POST /api/v1/plan/check` accepts at most 2048 bytes of application/json.
It permits only template-harmless-v1, observe-health and 1–1800 whole seconds.
Unknown fields, duplicate keys and unsupported capabilities fail closed.
See [the test inputs](../../tests/fixtures/riftrange/C03/README.md).
There is no destination, provider, command, image, credential or storage input.
Public configuration cannot grant execution. The standalone static web package
and Vite preview have no checker and do not simulate a successful result.

## Stop and recover

Ctrl+C or SIGTERM closes both listeners. The engine also observes the parent
pipe and shuts down on EOF. If the child fails, the web server exits nonzero.
A failed setup removes the generated executable from the launch path. Fix the
reported prerequisite and rerun setup. Use `npm start -- --port 4301` when the
default port is in use. No user data is stored or recovered at this stage.

Run `npm run doctor` to inspect built assets and `npm run test:engine` to exercise
the Go tests and supervised process tests. Run `npm run check` after installing
dependencies. Chromium is required for `npm run test:browser`. A successful
check does not establish authentication, persistence or provider readiness.
