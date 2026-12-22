# Operator Memory for AGH

Operator Memory gives an agent durable project and user context maintained by agents as readable
Markdown. This package is the AGH adapter of the Codex plugin `@aerovato/operator-codex` 0.6.1.

## What it does

- A `context` hook renders the Operator preamble with `operator-helper preamble` in the session
  workspace and injects it as the `operator-memory/preamble` prompt section. The section is
  refreshed on every request, so new, continued and compacted contexts all carry current memory.
- Two bundled skills, `operator-user-init` and `operator-project-init`, are registered with their
  original instructions. Invoke them by name; they run `operator-helper user init` and
  `operator-helper project init`.
- One read-only tool, `operator_status`, reports whether Operator Helper is installed and which
  version answers.

## Requirement: Operator Helper

The preamble and both setup skills use the external CLI `@aerovato/operator-helper`:

```sh
npm install -g @aerovato/operator-helper
operator-helper version
```

Set `OPERATOR_HELPER_BIN` to an absolute path when the CLI is installed outside `PATH`. While the
Helper is missing, `operator_status` reports it as its result and the context hook injects a short,
readable notice instead of memory; the session keeps working, and injection resumes as soon as the
CLI is installed.

## Mapping from the Codex adapter

| Codex 0.6.1 surface | AGH surface here |
| --- | --- |
| `SessionStart` / `SubagentStart` command hooks running `operator-helper preamble` | `context` hook returning the rendered text as one prompt section, re-rendered per request |
| Skills `operator-user-init`, `operator-project-init` | `ctx.skills.register` with the same SKILL.md bodies |
| Explicit on-demand diagnostics | read-only `operator_status` tool |

Not ported: the Codex rollout-transcript heuristics in `src/rollout.ts`. They only decide whether a
resumed or forked Codex transcript already carries the preamble before re-injecting it. AGH builds
context through the hook port on every request, so no transcript history is read here.

## License

BSD-3-Clause. See `LICENSE`, copied unchanged from the source package.
