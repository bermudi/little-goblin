# Status

## Sub-features

Service version, start time and uptime, memory state.

## How to get to it (user POV)

**Bot page** in Little Goblin's chat header → **Status**. Direct: `${URL}status`.

## Driving it with agent-browser

```sh
ab find role button click --name 'Bot page' --exact
ab find role link click --name 'Status' --exact
ab click 'details summary'
ab snapshot
```

Proof: under **Raw details**, `version` matches `package.json` and `started` is this
instance's boot time.

## Gotchas

Memory is off on a plain throwaway instance, and the memory stack itself is never part of one. Goblin's side of memory (status, browse, forget, blocked saves) can be driven against a fake upstream: see [memory.md](memory.md).
