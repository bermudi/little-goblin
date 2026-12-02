# Code enforces the Rule of Two

**Status:** Operator direction recorded; proposed design for review. Not shipped.

## Context

[Meta's Rule of Two](https://ai.meta.com/blog/practical-ai-agent-security/)
(2025-10-31) limits autonomous agents to two of three capabilities in one
context: process untrusted input, access private data, and change state or
send data out. The [operator's direction on #1012][direction] (2026-12-01):
code enforces the rule; [System One](../../GLOSSARY.md#system-one) watches and
may tighten it but never loosen it. Every personal Goblin turn starts on
the private side of the rule. [`buildSystemPrompt`](../../src/agent/prompt.ts)
loads `USER.md`, `AGENTS.md` and, for a configured bot with a memory file,
`MEMORY.md` when present. A missing file or empty chat does not grant an
exception. The separate Telegram guest persona returns before those reads;
this decision does not widen guest authority.

## Decision

First, a personal turn may read untrusted content or act autonomously,
not both. Once it has read untrusted content, an action needs the
operator's yes. Browser reads count ([#1013 ruling][browser-ruling],
2026-12-01). A browser output fence or a money gate on its own would leave
other paths open; neither is the enforcement plan.

Later, put reads that cause too many taps behind a reader with no private
context or credentials and no action authority. It brings back facts, not
raw text. The format and validation needed to make those facts safe for
an action-capable turn are unresolved.

[direction]: https://github.com/bermudi/little-goblin/issues/1012#issuecomment-7329949198
[browser-ruling]: https://github.com/bermudi/little-goblin/issues/1013#issuecomment-7329949667
