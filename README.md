# RiftRange

[![Source](https://github.com/Parsa-Emami/Riftrange/actions/workflows/contracts.yml/badge.svg?branch=main)](https://github.com/Parsa-Emami/Riftrange/actions/workflows/contracts.yml?query=branch%3Amain) [![Plan](https://github.com/Parsa-Emami/Riftrange/actions/workflows/plan.yml/badge.svg?branch=main)](https://github.com/Parsa-Emami/Riftrange/actions/workflows/plan.yml?query=branch%3Amain) [![Web](https://github.com/Parsa-Emami/Riftrange/actions/workflows/web.yml/badge.svg?branch=main)](https://github.com/Parsa-Emami/Riftrange/actions/workflows/web.yml?query=branch%3Amain)

[CI source integrity and dependency updates](docs/engineering/CI_SOURCE_INTEGRITY.md)


Open-source local-first web application under [Apache-2.0](LICENSE). **Current implementation: local Go plan checker with execution disabled. Complete domain workflow pending.**

## Clone and run the current workspace

Prerequisites: Linux x86_64, Go 1.27.4, Git, Node 24.19.0 and npm 11.17.0 (the version bundled with the verified Node distribution).

```sh
git clone https://github.com/Parsa-Emami/Riftrange.git
cd Riftrange
npm run setup
npm start
```

Open http://127.0.0.1:4173. Current features are a roadmap browser and local bounded JSON structure preview. No Python, database, paid/cloud account, public domain or sibling clone is needed for this shell. The [local engine](docs/engineering/ENGINE_LAUNCH.md) checks one synthetic plan without provisioning resources. [Clone guide](docs/engineering/CLONE_TO_RUN.md).

## Full product endpoint

Validate one fixed template -> start rootless nodes -> prove egress deny -> heartbeat -> kill/restart orchestrator -> reconcile -> run safe scenario -> repeated stop with no resource leaks.

[C30](plans/commits/C30.md) proves the first locally usable supported product from a clean clone, including restart/restore. [C40](plans/commits/C40.md) proves complete published OSS v1. These are future evidence gates, not current shell capability claims. [Runtime resources](ops/runtime-requirements.json).

## Implement the next commit

```sh
npm run plan -- status
npm run plan -- next
npm run plan -- show C07
npm run check
```

Each [work card](plans/COMMIT_ROADMAP.md) specifies paths, actions, resources, fixtures, acceptance, negative tests, command availability and rollback. [AGENTS.md](AGENTS.md) and [execution contract](docs/agents/EXECUTION_CONTRACT.md) let an agent resume from this repository alone. [فارسی](docs/ROADMAP_FA.md).

[Open-source contract](OPEN_SOURCE.md) · [Contributing](CONTRIBUTING.md) · [Third-party inventory](THIRD_PARTY_NOTICES.md) · [Definition of done](docs/release/DEFINITION_OF_DONE.md) · [Security](SECURITY.md). No DB schema, migration, .env or Dockerfile changes are authorized.
