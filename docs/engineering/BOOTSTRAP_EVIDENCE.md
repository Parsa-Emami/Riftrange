# Local bootstrap checks

Use the [engine launch guide](ENGINE_LAUNCH.md) with the locked C02 compiler.
Setup checks the installed compiler without auto-downloading another toolchain.
It installs locked web dependencies without lifecycle scripts, builds the web
workspace, then builds and renames the offline Go executable into dist/bin.
The supervisor starts only after both artifacts exist.

Run `npm run test:clone` from the repository root to clone the staged tree
to an isolated checkout and verify setup, web readiness and the real Go
health endpoint there. This smoke check covers the local launcher only.
See [C03 local evidence](../evidence/C03.json) for the tested inputs and
results. No Podman provider, container, external target or lab is started.
