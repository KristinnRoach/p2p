# Glossary

Plain-English definitions for key terms in this project. Use these exact words in code, comments, and replies.

Terms marked *(#47)* come from the open pair-recovery PR and are not on `main` yet.

## Rooms and members

- **Room**: A `P2PRoom`, a mesh group call where every member connects directly to every other member.
- **Member**: One participant listed in room presence, identified by its `memberId`. The local member's ID is the `peerId` option.
  - *Avoid*: "peer" for a room participant (the `peer*` events, `peerId` detail fields, and `onPeers` still use it; see the PR body).
- **Presence**: The backend's list of members currently in a room, delivered as a snapshot through `onPeers`. The room drives every connection from presence: a member in the snapshot gets a pair, a member missing from it loses its pair.
- **Watch**: Follow a room's presence without being in it (`watchP2PRoom`, room state `watching`). `join()` enters presence; `leave()` exits it and goes back to watching.
- **Leave / dispose**: `leave()` exits presence and keeps the room reusable. `dispose()` is permanent teardown. Low-level signaling and native WebRTC objects use `close()` instead.
- **Departure**: How a member left presence: `left` (explicit `leave()`) or `dropped` (vanished from the snapshot, e.g. presence expiry).
- **Capacity**: The most members a room admits (`memberCapacity`). Members already connected keep their place; extra members are refused, never swapped in.
  - *Avoid*: `maxPeers` (deprecated)
- **Alone**: The local member just lost its last remote member. Fires only on that change, not when joining an empty room.

## Connections

- **Session**: A `P2PSession`, one 1:1 WebRTC connection with startup, events, data channel, and media. Created by `startP2PSession` (initiator) or `joinP2PSession` (joiner).
- **Peer**: The `Peer` class, the lower-level wrapper around one `RTCPeerConnection` that a session builds on.
  - *Not to confuse with*: a room member.
- **Role**: Which side of a session sends the offer (`initiator`) or answers it (`joiner`). In a room, the member with the lower ID is the initiator.
- **Pair**: The room's session with one remote member, stored in `room.pairs` by `memberId`. A pair has exactly one session at a time.
- **Connect attempt**: One try to set up a pair's session. A newer connect attempt or teardown for the same member supersedes the old one, which must not touch the replacement.
  - *Not to confuse with*: a recovery attempt.
- **Local track slot**: A sender reserved before negotiation for one caller-defined ID, filled or swapped later with `setLocalTrack()`.
- **Owned stream**: A local stream the room created via `getLocalStream` and therefore stops on `leave()`/`dispose()`. A `localStream` passed in stays caller-owned and is never stopped.

## Signaling

- **Room signaling**: The adapter a room uses for presence (`join`, `leave`, `onPeers`) and to create pair signaling for each remote member (`P2PRoomSignaling`).
- **Pair signaling**: The 1:1 channel for one session's offer, answer, and ICE candidates (`RtcSignalingSource` / `RtcPairSignaling`).
  - *Avoid*: "peer signaling" (`createRelayPeerSignaling` returns pair signaling). Exception: the adapter method `createPeerSignaling` keeps its name, since `createPairSignaling` is already the top-level helper that normalizes a pair signaling source.
- **ICE restart request**: An optional pair-signaling message a joiner sends to ask the initiator for a restart offer.

## Recovery

- **ICE recovery**: Opt-in, bounded repair of an established session by restarting ICE on the same `RTCPeerConnection` (`iceRecovery` option, `ice*` events). The connection object and its senders are kept.
  - *Avoid*: "episode" for one run of recovery; say "recovery".
- **Recovery attempt**: One numbered try inside ICE recovery or pair recovery (`attempt`, `maxAttempts`), with backoff between tries. When the last try fails, recovery is exhausted.
- **Pair recovery** *(#47)*: Bounded, automatic rebuilds of a room pair while the member stays in presence (`pairRecovery` option, `pair*` events). Takes over when ICE recovery is exhausted or startup fails.
- **Rebuild** *(#47)*: Tear down a pair's session and start a fresh one with a new `RTCPeerConnection`. Used by pair recovery and by `reconnectMember()`.
  - *Not to confuse with*: ICE recovery, which keeps the connection.
- **Rejoin**: A member drops out of presence and returns under the same ID. The room treats it as a new member and builds a new pair; the old connection is never reused.
- **Reconnect**: Not one concept. Say ICE recovery, rebuild, or rejoin. Kept only in existing public names (`iceReconnecting`, `pairReconnecting`, `reconnectMember`).
