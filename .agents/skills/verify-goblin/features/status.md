# Status

## Sub-features

Service version, start time and uptime, memory state.

## How to get to it (user POV)

Sidebar → Status.

## Driving it with agent-browser

```sh
ab click 'button[aria-label="Status"]'
ab snapshot
```

Proof: version matches `package.json`, and `started` is this instance's boot time.

## Gotchas

Memory is off on a plain throwaway instance, and the memory stack itself is never part of one. Goblin's side of memory (status, browse, forget, blocked saves) can be driven against a fake upstream: see [memory.md](memory.md).
