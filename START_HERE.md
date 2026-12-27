# Continue RiftRange

Current: supervised local plan checker. Full domain workflow pending.

```sh
npm run setup
npm start
```

Use Go 1.27.4 on Linux x86_64 and Node 24.19+ within Node 24. Open http://127.0.0.1:4173. Read docs/engineering/CLONE_TO_RUN.md for actual prerequisites/capability. For implementation read AGENTS.md, docs/agents/EXECUTION_CONTRACT.md and ROADMAP.md, then use:

```sh
npm run validate:plan
npm run plan -- status
npm run plan -- next
```

Each task links exact work/resources/tests. C30 is first actual local usability and C40 full OSS v1; both require evidence. Do not run historical bootstrap or modify protected files.
