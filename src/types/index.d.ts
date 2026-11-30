// Public TypeScript declarations for @kidlib/p2p

export interface IceTransport {
  sendCandidate(candidate: RTCIceCandidateInit): void | Promise<void>;
  onRemoteCandidate(
    callback: (candidate: RTCIceCandidateInit) => void,
  ): void | (() => void);
}

/** Raw 1:1 WebRTC signaling source: offer/answer + ICE exchange between two peers. */
export interface RtcSignalingSource extends IceTransport {
  sendOffer(offer: RTCSessionDescriptionInit): void | Promise<void>;
  sendAnswer(answer: RTCSessionDescriptionInit): void | Promise<void>;
  onOffer(
    callback: (offer: RTCSessionDescriptionInit) => void,
  ): void | (() => void);
  onAnswer(
    callback: (answer: RTCSessionDescriptionInit) => void,
  ): void | (() => void);
  sendIceRestartRequest?(
    request: { requestId: string; rebuild?: boolean },
  ): void | Promise<void>;
  onIceRestartRequest?(
    callback: (request: { requestId: string; rebuild?: boolean }) => void,
  ): void | (() => void);
  /** Release transport resources; called when the pair signaling closes. */
  close?(): void | Promise<void>;
}

/** Normalized pair signaling returned by {@link createPairSignaling} — close always provided. */
export interface RtcPairSignaling extends RtcSignalingSource {
  close(): void | Promise<void>;
}

export type PeerState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'failed'
  | 'closed';

export interface IceRecoveryOptions {
  maxAttempts?: number;
  disconnectedGraceMs?: number;
  attemptTimeoutMs?: number;
  initialBackoffMs?: number;
  backoffFactor?: number;
  maxBackoffMs?: number;
}

export type IceRecoveryConfig = false | IceRecoveryOptions;

export type IceRecoveryReason =
  | 'failed'
  | 'disconnected'
  | 'remote-request';

export interface IceReconnectingDetail {
  attempt: number;
  maxAttempts: number;
  reason: IceRecoveryReason;
  nextDelayMs: number;
}

export interface IceReconnectedDetail {
  attempt: number;
  durationMs: number;
}

export interface IceReconnectFailedDetail {
  attempts: number;
  reason: IceRecoveryReason;
  error: Error;
}

export interface DisconnectedDetail {
  reason: 'disconnected' | 'failed';
  iceRecoveryScheduled: boolean;
}

export type IceServersProviderReason =
  | 'initial'
  | 'scheduled-refresh'
  | 'ice-restart'
  | 'manual';

export interface IceServersProviderResult {
  iceServers: RTCIceServer[];
  /** Epoch milliseconds. Omit for credentials that do not expire. */
  expiresAt?: number;
}

export type IceServersProvider = (options: {
  reason: IceServersProviderReason;
  signal: AbortSignal;
}) => Promise<IceServersProviderResult>;

export interface RemoteStreamDetail {
  stream: MediaStream;
  track: MediaStreamTrack;
  event: RTCTrackEvent;
}

export interface StateChangeDetail {
  state: PeerState;
  previous: PeerState;
}

export interface ErrorDetail {
  error: Error;
  phase?: string;
}

export interface MessageDetail {
  data: unknown;
}

export interface DataChannelDetail {
  channel: RTCDataChannel;
}

export interface P2PSessionEvents {
  remoteStream: RemoteStreamDetail;
  remoteTrack: RemoteStreamDetail;
  statechange: StateChangeDetail;
  connected: Record<string, never>;
  disconnected: DisconnectedDetail;
  iceReconnecting: IceReconnectingDetail;
  iceReconnected: IceReconnectedDetail;
  iceReconnectFailed: IceReconnectFailedDetail;
  datachannel: DataChannelDetail;
  open: Record<string, never>;
  message: MessageDetail;
  close: Record<string, never>;
  error: ErrorDetail;
  track: { track: MediaStreamTrack; streams: MediaStream[] };
}

export interface P2PSession {
  readonly role: 'initiator' | 'joiner';
  readonly state: PeerState;
  readonly dataChannel: RTCDataChannel | null;
  readonly remoteStream: MediaStream | null;
  /** Underlying connection for advanced tuning (sender parameters, getStats). */
  readonly peerConnection: RTCPeerConnection | null;
  readonly ready: Promise<void>;

  on<K extends keyof P2PSessionEvents>(
    type: K,
    callback: (detail: P2PSessionEvents[K], event: CustomEvent) => void,
  ): () => void;
  on(
    type: string,
    callback: (detail: unknown, event: CustomEvent) => void,
  ): () => void;

  once<K extends keyof P2PSessionEvents>(
    type: K,
    callback: (detail: P2PSessionEvents[K], event: CustomEvent) => void,
  ): () => void;
  once(
    type: string,
    callback: (detail: unknown, event: CustomEvent) => void,
  ): () => void;

  off(type: string, callback: (...args: unknown[]) => void): void;
  send(data: unknown): void;
  setLocalTrack(slotId: string, track: MediaStreamTrack | null): Promise<void>;
  dispose(): void;
}

export interface LocalTrackSlot {
  id: string;
  kind: 'audio' | 'video';
  track?: MediaStreamTrack | null;
}

export interface P2PSessionOptions {
  signaling: RtcSignalingSource;
  localStream?: MediaStream | null;
  localTrackSlots?: LocalTrackSlot[];
  audioOnly?: boolean;
  dataChannel?: boolean;
  dataChannelLabel?: string;
  rtcConfig?: RTCConfiguration;
  iceRecovery?: IceRecoveryConfig;
  iceServersProvider?: IceServersProvider;
  iceServersRefreshMarginMs?: number;
  startTimeoutMs?: number;
  connectedTimeoutMs?: number;
  /**
   * Milliseconds to wait for the data channel to open. Defaults to `10000` when
   * `dataChannel` is true, or `0` otherwise. Pass `0` to disable the timeout.
   */
  dataChannelOpenTimeoutMs?: number;
  /**
   * Whether data-channel readiness is required during session startup.
   * Defaults to `false` when local or negotiated remote media is present so a
   * stalled data channel emits a non-fatal `error` without tearing down media,
   * and `true` for data-only sessions.
   */
  dataChannelRequired?: boolean;
  signal?: AbortSignal | null;
  onRemoteStream?: (detail: RemoteStreamDetail, event: CustomEvent) => void;
  onRemoteTrack?: (detail: RemoteStreamDetail, event: CustomEvent) => void;
  onDataChannel?: (detail: DataChannelDetail, event: CustomEvent) => void;
}

export function startP2PSession(
  options: P2PSessionOptions,
): Promise<P2PSession>;
export function joinP2PSession(options: P2PSessionOptions): Promise<P2PSession>;

export interface P2PRoomPeerSignalingOptions {
  localPeerId: string;
  remotePeerId: string;
}

export type P2PRoomPresenceData = Record<string, unknown>;

export interface P2PRoomPresenceMember {
  memberId: string;
  data?: P2PRoomPresenceData;
}

export type P2PRoomDepartureReason = 'left' | 'dropped';

export interface P2PRoomDeparture {
  memberId: string;
  reason: 'left';
}

export interface P2PRoomPresenceSnapshot {
  members: P2PRoomPresenceMember[];
  /** Explicit departures in this membership transition. Missing members default to `dropped`. */
  departed?: P2PRoomDeparture[];
}

export type RelaySignalingEnvelope =
  | { kind: 'offer'; offer: RTCSessionDescriptionInit }
  | { kind: 'answer'; answer: RTCSessionDescriptionInit }
  | { kind: 'candidate'; candidate: RTCIceCandidateInit }
  | {
      kind: 'ice-restart-request';
      iceRestartRequest: { requestId: string; rebuild?: boolean };
    };

export interface RelayPeerSignalingOptions {
  remotePeerId: string;
  send(
    toPeerId: string,
    message: RelaySignalingEnvelope,
  ): void | Promise<void>;
  onMessage(
    callback: (fromPeerId: string, message: unknown) => void,
  ): void | (() => void);
}

export interface P2PRoomSignaling {
  join(peerId: string, data?: P2PRoomPresenceData): void | Promise<void>;
  /** Explicitly remove this peer from presence. Backend record semantics are adapter-owned. */
  leave(peerId: string): void | Promise<void>;
  refreshPresence?(
    peerId: string,
    data?: P2PRoomPresenceData,
  ): void | Promise<void>;
  updatePresenceData?(
    peerId: string,
    data: P2PRoomPresenceData,
  ): void | Promise<void>;
  /**
   * Subscribe to room presence. MUST emit an initial snapshot to every
   * subscriber — including watchers that have not joined — and keep them
   * updated. Capacity enforcement (`memberCapacity`) and `watchP2PRoom`
   * depend on it; a backend that only notifies joined peers breaks both.
   */
  onPeers(
    callback: (peers: P2PRoomPresenceSnapshot) => void,
  ): void | (() => void);
  /** Must return synchronously — the room calls this inline during peer connection setup. */
  createPeerSignaling(options: P2PRoomPeerSignalingOptions): RtcSignalingSource;
  /**
   * Optional permanent adapter teardown. Release provider-owned listeners,
   * sockets, timers, or scoped backend records; do not assume whole-room
   * backend data can always be deleted.
   */
  cleanupSignaling?(): void | Promise<void>;
}

export type P2PRoomState =
  | 'watching'
  | 'joining'
  | 'joined'
  | 'leaving'
  | 'closed';

export interface P2PRoomStateChangeDetail {
  state: P2PRoomState;
  previous: P2PRoomState;
}

export interface PeerStreamDetail extends RemoteStreamDetail {
  peerId: string;
}

export interface MemberStreamDetail extends RemoteStreamDetail {
  memberId: string;
}

export interface RemoteMemberStream {
  memberId: string;
  stream: MediaStream;
}

export interface PeerLeftDetail {
  peerId: string;
  memberId?: string;
  stream: MediaStream | null;
  reason: P2PRoomDepartureReason;
}

export interface MemberLeftDetail {
  memberId: string;
  stream: MediaStream | null;
  reason: P2PRoomDepartureReason;
}

export interface MemberStreamRemovedDetail {
  memberId: string;
  stream: MediaStream;
}

export interface PeerStreamRemovedDetail {
  peerId: string;
  memberId?: string;
  stream: MediaStream;
}

export interface AloneDetail {
  members: string[];
  memberCount: number;
  /** `left` only when every departure that made the room alone was explicit. */
  reason: P2PRoomDepartureReason;
}

export interface PeerErrorDetail {
  peerId: string;
  memberId?: string;
  error: Error;
  phase?: string;
}

export interface MemberErrorDetail {
  memberId: string;
  error: Error;
}

export interface RoomIceReconnectingDetail extends IceReconnectingDetail {
  memberId: string;
  peerId: string;
}

export interface RoomIceReconnectedDetail extends IceReconnectedDetail {
  memberId: string;
  peerId: string;
}

export interface RoomIceReconnectFailedDetail
  extends IceReconnectFailedDetail {
  memberId: string;
  peerId: string;
}

export type MemberConnectionState =
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'reconnecting'
  | 'failed';

export interface MemberStateChangeDetail {
  memberId: string;
  state: MemberConnectionState;
  previous: MemberConnectionState | null;
}

export interface PairRecoveryOptions {
  maxAttempts?: number;
  initialBackoffMs?: number;
  backoffFactor?: number;
  maxBackoffMs?: number;
}

export type PairRecoveryConfig = boolean | PairRecoveryOptions;

export type PairRecoveryReason =
  | 'start-failed'
  | 'connection-failed'
  | 'ice-reconnect-failed'
  | 'remote-replaced'
  | 'manual';

export interface RoomPairReconnectingDetail {
  memberId: string;
  peerId: string;
  attempt: number;
  maxAttempts: number;
  reason: PairRecoveryReason;
  nextDelayMs: number;
}

export interface RoomPairReconnectedDetail {
  memberId: string;
  peerId: string;
  attempt: number;
  durationMs: number;
  reason: PairRecoveryReason;
}

export interface RoomPairReconnectFailedDetail {
  memberId: string;
  peerId: string;
  attempts: number;
  reason: PairRecoveryReason;
  error: Error;
}

export interface LocalStreamDetail {
  stream: MediaStream;
}

export interface CreateRoomSignalingOptions {
  roomId: string;
}

export interface RoomFullDetail {
  members: string[];
  memberCount: number;
  memberCapacity: number;
  /** @deprecated Use members. */
  peerIds: string[];
  /** @deprecated Use memberCapacity. */
  maxPeers: number;
}

export interface MembersChangedDetail {
  members: string[];
  memberPresence: P2PRoomPresenceMember[];
  memberCount: number;
  memberCapacity: number;
}

export interface RoomDataChannelDetail {
  peerId: string;
  memberId?: string;
  channel: RTCDataChannel;
}

export interface RoomDataChannelMessageDetail extends RoomDataChannelDetail {
  data: unknown;
}

export interface RoomPeerConnectionDetail {
  memberId: string;
  peerConnection: RTCPeerConnection;
}

export interface P2PRoomEvents {
  memberJoined: { memberId: string };
  memberLeft: MemberLeftDetail;
  memberStream: MemberStreamDetail;
  memberStreamRemoved: MemberStreamRemovedDetail;
  memberTrack: MemberStreamDetail;
  memberStateChange: MemberStateChangeDetail;
  membersChanged: MembersChangedDetail;
  /** Local peer is the only remaining member (fires when the last remote member leaves). */
  alone: AloneDetail;
  statechange: P2PRoomStateChangeDetail;
  /** @deprecated Use memberJoined. */
  peerJoined: { peerId: string; memberId?: string };
  /** @deprecated Use memberLeft. */
  peerLeft: PeerLeftDetail;
  /** @deprecated Use memberStream. */
  peerStream: PeerStreamDetail;
  /** @deprecated Use memberStreamRemoved. */
  peerStreamRemoved: PeerStreamRemovedDetail;
  /** @deprecated Use memberTrack. */
  peerTrack: PeerStreamDetail;
  localStream: LocalStreamDetail;
  full: RoomFullDetail;
  dataChannel: RoomDataChannelDetail;
  dataChannelOpen: RoomDataChannelDetail;
  dataChannelMessage: RoomDataChannelMessageDetail;
  dataChannelClose: RoomDataChannelDetail;
  iceReconnecting: RoomIceReconnectingDetail;
  iceReconnected: RoomIceReconnectedDetail;
  iceReconnectFailed: RoomIceReconnectFailedDetail;
  pairReconnecting: RoomPairReconnectingDetail;
  pairReconnected: RoomPairReconnectedDetail;
  pairReconnectFailed: RoomPairReconnectFailedDetail;
  /** A member's connection is established and listed by getPeerConnection(). */
  peerConnection: RoomPeerConnectionDetail;
  error: PeerErrorDetail;
}

export interface P2PRoomOptions {
  signaling?: P2PRoomSignaling;
  /** Lazy room signaling factory. Requires roomId and runs before the room subscribes to peers. */
  createSignaling?: (
    options: CreateRoomSignalingOptions,
  ) => P2PRoomSignaling | Promise<P2PRoomSignaling>;
  roomId?: string;
  peerId: string;
  /** Caller-owned stream. The room uses it but does not stop its tracks. */
  localStream?: MediaStream | null;
  /** Room-owned stream factory. Tracks are stopped by leave(), dispose(), and failed joins. */
  getLocalStream?: () => MediaStream | Promise<MediaStream | null> | null;
  /** Opt-in stable publication slots. Slot tracks remain caller-owned. */
  localTrackSlots?: LocalTrackSlot[];
  audioOnly?: boolean;
  dataChannel?: boolean;
  dataChannelLabel?: string;
  /**
   * Milliseconds to wait for each pair's data channel to open. Defaults to
   * `10000` when `dataChannel` is true, or `0` otherwise. Pass `0` to disable.
   */
  dataChannelOpenTimeoutMs?: number;
  /**
   * Whether data-channel readiness is required during pair startup. Defaults
   * to `false` when local or negotiated remote media is present, and `true`
   * for data-only rooms.
   */
  dataChannelRequired?: boolean;
  memberCapacity?: number;
  presenceData?: P2PRoomPresenceData;
  /** Dispose the room automatically when the last remote member leaves. Default false. */
  autoDisposeWhenAlone?: boolean;
  /** @deprecated Use memberCapacity. */
  maxPeers?: number;
  rtcConfig?: RTCConfiguration;
  iceRecovery?: IceRecoveryConfig;
  /**
   * Bounded session-level pair rebuild recovery while a member stays in room
   * presence. Enabled by default (`maxAttempts: 3`); pass `false` to disable.
   */
  pairRecovery?: PairRecoveryConfig;
  iceServersProvider?: IceServersProvider;
  iceServersRefreshMarginMs?: number;
  startTimeoutMs?: number;
  connectedTimeoutMs?: number;
  signal?: AbortSignal | null;
  onMemberStream?: (detail: MemberStreamDetail, event: CustomEvent) => void;
  onMemberTrack?: (detail: MemberStreamDetail, event: CustomEvent) => void;
  onMemberJoined?: (
    detail: { memberId: string },
    event: CustomEvent,
  ) => void;
  onMemberLeft?: (detail: MemberLeftDetail, event: CustomEvent) => void;
  onMemberStreamRemoved?: (
    detail: MemberStreamRemovedDetail,
    event: CustomEvent,
  ) => void;
  onMemberStateChange?: (
    detail: MemberStateChangeDetail,
    event: CustomEvent,
  ) => void;
  onAlone?: (detail: AloneDetail, event: CustomEvent) => void;
  onMembersChanged?: (
    detail: MembersChangedDetail,
    event: CustomEvent,
  ) => void;
  onStateChange?: (
    detail: P2PRoomStateChangeDetail,
    event: CustomEvent,
  ) => void;
  /** @deprecated Use onMemberStream. */
  onPeerStream?: (detail: PeerStreamDetail, event: CustomEvent) => void;
  /** @deprecated Use onMemberTrack. */
  onPeerTrack?: (detail: PeerStreamDetail, event: CustomEvent) => void;
  /** @deprecated Use onMemberJoined. */
  onPeerJoined?: (detail: { peerId: string }, event: CustomEvent) => void;
  /** @deprecated Use onMemberLeft. */
  onPeerLeft?: (detail: PeerLeftDetail, event: CustomEvent) => void;
  onLocalStream?: (detail: LocalStreamDetail, event: CustomEvent) => void;
  onFull?: (detail: RoomFullDetail, event: CustomEvent) => void;
  onDataChannel?: (detail: RoomDataChannelDetail, event: CustomEvent) => void;
  onDataChannelOpen?: (
    detail: RoomDataChannelDetail,
    event: CustomEvent,
  ) => void;
  onDataChannelMessage?: (
    detail: RoomDataChannelMessageDetail,
    event: CustomEvent,
  ) => void;
  onDataChannelClose?: (
    detail: RoomDataChannelDetail,
    event: CustomEvent,
  ) => void;
  onIceReconnecting?: (
    detail: RoomIceReconnectingDetail,
    event: CustomEvent,
  ) => void;
  onIceReconnected?: (
    detail: RoomIceReconnectedDetail,
    event: CustomEvent,
  ) => void;
  onIceReconnectFailed?: (
    detail: RoomIceReconnectFailedDetail,
    event: CustomEvent,
  ) => void;
  onPairReconnecting?: (
    detail: RoomPairReconnectingDetail,
    event: CustomEvent,
  ) => void;
  onPairReconnected?: (
    detail: RoomPairReconnectedDetail,
    event: CustomEvent,
  ) => void;
  onPairReconnectFailed?: (
    detail: RoomPairReconnectFailedDetail,
    event: CustomEvent,
  ) => void;
  onPeerConnection?: (
    detail: RoomPeerConnectionDetail,
    event: CustomEvent,
  ) => void;
  onError?: (detail: PeerErrorDetail, event: CustomEvent) => void;
}

export declare class P2PRoom extends EventTarget {
  constructor(options: P2PRoomOptions);

  readonly roomId: string | null;
  readonly peerId: string;
  readonly members: string[];
  readonly memberPresence: P2PRoomPresenceMember[];
  readonly memberCount: number;
  readonly memberCapacity: number;
  /** @deprecated Use memberCapacity. */
  readonly maxPeers: number;
  readonly isFull: boolean;
  readonly state: P2PRoomState;
  readonly localStream: MediaStream | null;
  readonly pairs: Map<string, P2PSession>;
  readonly remoteStreams: Map<string, MediaStream>;
  readonly remoteMemberStreams: RemoteMemberStream[];
  readonly dataChannels: Map<string, RTCDataChannel>;
  readonly ready: Promise<void>;

  on<K extends keyof P2PRoomEvents>(
    type: K,
    callback: (detail: P2PRoomEvents[K], event: CustomEvent) => void,
  ): () => void;
  on(
    type: string,
    callback: (detail: unknown, event: CustomEvent) => void,
  ): () => void;
  off(type: string, callback: (...args: unknown[]) => void): void;
  join(data?: P2PRoomPresenceData): Promise<void>;
  setPresenceData(data: P2PRoomPresenceData): Promise<void>;
  setLocalTrack(slotId: string, track: MediaStreamTrack | null): Promise<void>;
  /** Connected member's RTCPeerConnection, or null. */
  getPeerConnection(memberId: string): RTCPeerConnection | null;
  /** Snapshot of connected members' RTCPeerConnections, keyed by memberId. */
  peerConnections(): Map<string, RTCPeerConnection>;
  /** Current connection state for a remote member in presence, or null. */
  getMemberState(memberId: string): MemberConnectionState | null;
  /** Snapshot of tracked remote members' connection states, keyed by memberId. */
  memberStates(): Map<string, MemberConnectionState>;
  /** Tear down any existing pair for a present member and rebuild a fresh session. */
  reconnectMember(memberId: string): Promise<void>;
  leave(): Promise<void>;
  send(memberId: string, data: unknown): void;
  broadcast(data: unknown): number;
  dispose(): Promise<void>;
}

/** Create and immediately join a mesh room. */
export function joinP2PRoom(options: P2PRoomOptions): Promise<P2PRoom>;
/** Subscribe to room presence without joining; call room.join() later to enter. */
export function watchP2PRoom(options: P2PRoomOptions): Promise<P2PRoom>;

export declare class RoomFullError extends Error {
  constructor(message?: string);
}

export declare class LocalStreamError extends Error {
  readonly cause?: unknown;
  constructor(message?: string, options?: { cause?: unknown });
}

export interface LocalTrackReplacementFailure {
  memberId: string;
  error: unknown;
}

export declare class LocalTrackReplacementError extends AggregateError {
  readonly slotId: string;
  readonly failures: LocalTrackReplacementFailure[];
  constructor(slotId: string, failures: LocalTrackReplacementFailure[]);
}

export function isRoomFullError(error: unknown): error is RoomFullError;
export function isLocalStreamError(error: unknown): error is LocalStreamError;

export function createPairSignaling(
  source: RtcSignalingSource,
): RtcPairSignaling;

export function createRelayPeerSignaling(
  options: RelayPeerSignalingOptions,
): RtcPairSignaling;

/**
 * Validate a room signaling source at dev time. Throws with a clear message
 * if any required method is missing or has the wrong type.
 */
export function validateRoomSignaling(source: unknown): void;

export function createRoomSignaling(
  source: P2PRoomSignaling,
): P2PRoomSignaling & {
  createPeerSignaling(options: P2PRoomPeerSignalingOptions): RtcPairSignaling;
  close(): void | Promise<void>;
};

export interface AttachRemoteStreamOptions {
  onStream?: (detail: RemoteStreamDetail) => void;
  onTrack?: (detail: RemoteStreamDetail) => void;
}

export function attachRemoteStream(
  peerOrPc:
    | EventTarget
    | { on?: (...args: unknown[]) => unknown; pc?: RTCPeerConnection },
  options?: AttachRemoteStreamOptions,
): () => void;

export declare const PEER_STATES: Readonly<{
  IDLE: 'idle';
  CONNECTING: 'connecting';
  CONNECTED: 'connected';
  DISCONNECTED: 'disconnected';
  FAILED: 'failed';
  CLOSED: 'closed';
}>;

/** Stable `error.code` values on Peer.start / P2PSession / P2PRoom startup failures. */
export declare const P2P_ERROR_CODES: Readonly<{
  START_TIMEOUT: 'START_TIMEOUT';
  START_CLOSED: 'START_CLOSED';
  SIGNAL_BUFFER_LIMIT: 'SIGNAL_BUFFER_LIMIT';
  CONNECTION_FAILED: 'CONNECTION_FAILED';
  CONNECTION_CLOSED: 'CONNECTION_CLOSED';
  CONNECTION_TIMEOUT: 'CONNECTION_TIMEOUT';
  DATA_CHANNEL_OPEN_TIMEOUT: 'DATA_CHANNEL_OPEN_TIMEOUT';
  DATA_CHANNEL_CLOSED: 'DATA_CHANNEL_CLOSED';
  ABORTED: 'ABORTED';
}>;

export type P2PErrorCode =
  (typeof P2P_ERROR_CODES)[keyof typeof P2P_ERROR_CODES];

export interface PeerEvents {
  statechange: StateChangeDetail;
  connected: Record<string, never>;
  disconnected: DisconnectedDetail;
  iceReconnecting: IceReconnectingDetail;
  iceReconnected: IceReconnectedDetail;
  iceReconnectFailed: IceReconnectFailedDetail;
  datachannel: DataChannelDetail;
  open: Record<string, never>;
  message: MessageDetail;
  close: Record<string, never>;
  error: ErrorDetail;
  track: { track: MediaStreamTrack; streams: MediaStream[] };
}

export declare class Peer extends EventTarget {
  constructor(options: {
    role: 'initiator' | 'joiner';
    signaling: RtcSignalingSource;
    localStream?: MediaStream | null;
    localTrackSlots?: LocalTrackSlot[];
    audioOnly?: boolean;
    dataChannel?: boolean;
    dataChannelLabel?: string;
    rtcConfig?: RTCConfiguration;
    iceRecovery?: IceRecoveryConfig;
    iceServersProvider?: IceServersProvider;
    iceServersRefreshMarginMs?: number;
  });

  readonly role: 'initiator' | 'joiner';
  readonly state: PeerState;
  readonly pc: RTCPeerConnection | null;
  readonly dataChannel: RTCDataChannel | null;

  on<K extends keyof PeerEvents>(
    type: K,
    callback: (detail: PeerEvents[K], event: CustomEvent) => void,
  ): () => void;
  on(
    type: string,
    callback: (detail: unknown, event: CustomEvent) => void,
  ): () => void;

  once<K extends keyof PeerEvents>(
    type: K,
    callback: (detail: PeerEvents[K], event: CustomEvent) => void,
  ): () => void;

  off(type: string, callback: (...args: unknown[]) => void): void;
  send(data: unknown): void;
  setLocalTrack(slotId: string, track: MediaStreamTrack | null): Promise<void>;
  dispose(): void;

  start(options?: {
    startTimeoutMs?: number;
    connectedTimeoutMs?: number;
    dataChannelOpenTimeoutMs?: number;
    signal?: AbortSignal | null;
  }): Promise<void>;
}

export function setLogger(fn: (...args: unknown[]) => void): void;
