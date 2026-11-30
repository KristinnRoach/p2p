---
'@kidlib/p2p': patch
---

Add bounded session-level `pairRecovery`, asymmetric restart coordination, per-member connection state (`getMemberState()`, `memberStates()`, `memberStateChange`, `pairReconnecting`, `pairReconnected`, `pairReconnectFailed`), and manual `reconnectMember(memberId)` to `P2PRoom` (and `@kidlib/p2p/solid`). Decouple `dataChannelOpenTimeoutMs` on media sessions via `dataChannelRequired` (defaulting to `false` when local or negotiated remote media is present) so a stalled data channel emits a non-fatal `error` without tearing down an active media call, and preserve `source.close()` when wrapping pair signaling in `createPairSignaling()`.
