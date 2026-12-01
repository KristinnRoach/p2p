---
'@kidlib/p2p': patch
---

`createPairSignaling().close()` now calls the wrapped source's optional `close()`. Pair signaling built with `createRelayPeerSignaling` previously kept its message subscription after the room closed a pair, leaking one listener per connection attempt.
