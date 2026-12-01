---
'@kidlib/p2p': minor
---

Remove the per-module subpath exports (`./config`, `./ice`, `./logger`, `./peer`, `./remote-stream`, `./room`, `./rtt`, `./sdp`, `./session`, `./signaling`, `./tracks`). Import the public API from `@kidlib/p2p` and the Solid adapter from `@kidlib/p2p/solid`. The low-level helpers (`./ice`, `./sdp`, `./tracks`, `./config`), the internal `log` function from `./logger`, and the unused `getRTT`/`checkAndWarnRTT` helpers are no longer public.
