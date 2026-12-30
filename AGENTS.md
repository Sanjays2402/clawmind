# AGENTS.md

Instructions for AI coding agents, and a quick start for people.

Answers questions about your own notes and files, on your own machine, and cites the exact lines. A pnpm monorepo in TypeScript. [CONTRIBUTING.md](CONTRIBUTING.md) applies too.

## Set up and check

You need Node 20.10 or newer and pnpm 9.

```bash
pnpm install
pnpm typecheck
pnpm exec turbo run test --only
```

To test one package only:

```bash
cd packages/store
pnpm exec vitest run
```

The tests need no model and no network. On Windows, a few tests about file paths fail; they pass on Linux and macOS.

## Where things are

- `packages/ingest`: finds files, splits them into chunks and indexes them
- `packages/store`: the keyword index, the vector store and the list of indexed files
- `packages/embed`, `packages/llm`: talk to embedding and language models, with fallbacks
- `packages/rag`: search, ranking, answers and citations
- `apps/api`, `apps/web`, `apps/cli`: the server, the web page and the command line
- [docs/](docs/): how it all fits together

## Rules for this project

- Notes stay on the user's machine. Never send them anywhere new, and never write them to logs.
- A citation must point to the right file and lines. Test that when you change how files are split.
- The keyword index, the vector store and the list of files must agree with each other, also after an error.
- Models can be slow, offline or stop halfway. Handle all three.
- Notes and model answers are untrusted text.

## Pull requests

- Fix one issue per pull request, and keep the change small.
- Start with a test that fails, then fix the code. The test should pass afterwards.
- Run the checks above and say in the pull request what you ran and what happened. If something fails, say so.
- Link the issue, for example `Fixes #1`, and explain in plain words what was wrong and why the change fixes it.
- Don't reformat code you didn't change, add dependencies without a reason, or weaken a test to make it pass.
- Never commit keys, tokens or personal data. Use made-up values in tests.

Good places to start: [issues labelled `agent-friendly`](https://github.com/Sanjays2402/clawmind/issues?q=is%3Aissue+is%3Aopen+label%3Aagent-friendly). Each one says when the work counts as done.
