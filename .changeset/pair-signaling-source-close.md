---
'@kidlib/p2p': patch
---

Room signaling now calls a pair source's optional `close()` when it closes that pair. Pair signaling built with `createRelayPeerSignaling` previously kept its message subscription after the room closed a pair, leaking one listener per connection attempt. `createPairSignaling()` on its own is unchanged.
