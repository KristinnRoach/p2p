---
'@kidlib/p2p': patch
---

Fix a room race where removing and immediately re-adding a member while its connection was still negotiating let the aborted attempt tear down the replacement attempt. A superseded attempt now only cleans up its own pair signaling and ignores late stream, track, and data channel callbacks.
