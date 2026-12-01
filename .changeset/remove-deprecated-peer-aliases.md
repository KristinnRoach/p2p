---
'@kidlib/p2p': minor
---

Remove the deprecated `peer*` room aliases. Use `memberJoined`, `memberLeft`, `memberStream`, `memberStreamRemoved` and `memberTrack` (and their `onMember*` options) instead of `peerJoined`, `peerLeft`, `peerStream`, `peerStreamRemoved` and `peerTrack` (and `onPeer*`). Use the `memberCapacity` option and property instead of `maxPeers`. The `full` event detail no longer includes `peerIds` or `maxPeers`; use `members` and `memberCapacity`. The `PeerStreamDetail`, `PeerLeftDetail` and `PeerStreamRemovedDetail` types are removed.
