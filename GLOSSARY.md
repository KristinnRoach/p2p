# Glossary

Plain-English definitions for key terms in this project. Use these exact words in code, comments, and replies.

## Rooms and members

- **Room**: A `P2PRoom`, a mesh group call where every member connects directly to every other member.
- **Member**: One participant listed in room presence, identified by its `memberId`. The local member's ID is the `peerId` option.
  - *Avoid*: "peer" for a room participant. Some older API names still use it and are kept as is: `peerId` (option, `room.peerId`, and some event details), `onPeers`, `createPeerSignaling`, `localPeerId` / `remotePeerId`, and `createRelayPeerSignaling`. They all hold or handle member IDs.
- **Presence**: The backend's list of members currently in a room, delivered as a snapshot through `onPeers`. The room drives every connection from presence: a member in the snapshot gets a pair while the room has capacity for it, and a member missing from the snapshot loses its pair.
- **Watch**: Follow a room's presence without being in it (`watchP2PRoom`, room state `watching`). `join()` enters presence; `leave()` exits it and goes back to watching.
- **Leave / dispose**: `leave()` exits presence and keeps the room reusable. `dispose()` is permanent teardown. Low-level signaling and native WebRTC objects use `close()` instead.
- **Departure**: How a member left presence: `left` (explicit `leave()`) or `dropped` (vanished from the snapshot, e.g. presence expiry).
- **Capacity**: The most members a room admits (`memberCapacity`). Members already connected keep their place and are never evicted. Extra members get no pair; when an admitted member leaves, the next extra member in presence order takes the free place.
- **Alone**: The local member just lost its last remote member. Fires only on that change, not when joining an empty room.

## Connections

- **Session**: A `P2PSession`, one 1:1 WebRTC connection with startup, events, data channel, and media. Created by `startP2PSession` (initiator) or `joinP2PSession` (joiner).
- **Peer**: The `Peer` class, the lower-level wrapper around one `RTCPeerConnection` that a session builds on.
  - *Not to confuse with*: a room member.
- **Role**: Which side of a session sends the offer (`initiator`) or answers it (`joiner`). In a room, the member with the lower ID is the initiator.
- **Pair**: The room's session with one remote member, stored in `room.pairs` by `memberId`.
- **Local track slot**: A sender reserved before negotiation for one caller-defined ID, filled or swapped later with `setLocalTrack()`.
- **Owned stream**: A local stream the room created via `getLocalStream` and therefore stops on `leave()`/`dispose()`. A `localStream` passed in stays caller-owned and is never stopped.

## Signaling

- **Room signaling**: The adapter a room uses for presence (`join`, `leave`, `onPeers`) and to create pair signaling for each remote member (`P2PRoomSignaling`).
- **Pair signaling**: The 1:1 channel for one session's offer, answer, and ICE candidates (`RtcSignalingSource` / `RtcPairSignaling`). `createPeerSignaling` and `createRelayPeerSignaling` both return pair signaling.
- **ICE restart request**: An optional pair-signaling message a joiner sends to ask the initiator for a restart offer.

## Recovery

- **ICE recovery**: Opt-in, bounded repair of an established session by restarting ICE on the same `RTCPeerConnection` (`iceRecovery` option, `iceReconnecting` / `iceReconnected` / `iceReconnectFailed` events). Each numbered try is an *attempt*; when the last attempt fails, recovery is exhausted and teardown is up to the caller.
