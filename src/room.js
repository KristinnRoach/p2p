import { startP2PSession, joinP2PSession } from './session.js';
import {
  PEER_STATES,
  P2P_ERROR_CODES,
  createAbortError as createPeerAbortError,
  createP2PError,
} from './peer.js';
import { createRoomSignaling } from './signaling.js';
import { log } from './logger.js';
import { createIceServersManager } from './ice-servers.js';
import { rtcConfig as defaultRtcConfig } from './config.js';
import {
  assertLocalTrackKind,
  normalizeLocalTrackSlots,
} from './local-track-slots.js';

const PRESENCE_HEARTBEAT_MS = 5000;
const PAIR_RECOVERY_DEFAULTS = Object.freeze({
  maxAttempts: 3,
  initialBackoffMs: 1000,
  backoffFactor: 2,
  maxBackoffMs: 8000,
});

/**
 * Join a mesh room for N-way group calls. Each remote peer gets its own
 * underlying 1:1 {@link P2PSession} managed automatically. For simple 1:1
 * calls use {@link startP2PSession} / {@link joinP2PSession} instead.
 *
 * @param {Object} options
 * @param {false|Object} [options.iceRecovery=false]
 *   Opt in to bounded ICE restart recovery for every managed pair.
 * @returns {Promise<P2PRoom>}
 */
export async function joinP2PRoom(options = {}) {
  const room = new P2PRoom(options);
  try {
    await room.ready;
    return room;
  } catch (error) {
    void room
      .dispose()
      .catch((disposeError) =>
        log('[Room] dispose after failed join threw:', disposeError),
      );
    throw error;
  }
}

/**
 * Watch a mesh room's presence without joining it. Call room.join() to enter
 * presence and start connecting to peers.
 *
 * @param {Object} options
 * @param {false|Object} [options.iceRecovery=false]
 *   Opt in to bounded ICE restart recovery for every managed pair.
 * @returns {Promise<P2PRoom>}
 */
export async function watchP2PRoom(options = {}) {
  const room = new P2PRoom({ ...options, autoJoin: false });
  try {
    await room.ready;
    return room;
  } catch (error) {
    void room
      .dispose()
      .catch((disposeError) =>
        log('[Room] dispose after failed watch threw:', disposeError),
      );
    throw error;
  }
}

export class P2PRoom extends EventTarget {
  constructor(options = {}) {
    super();
    const {
      signaling,
      createSignaling = null,
      roomId = null,
      peerId,
      localStream = null,
      getLocalStream = null,
      localTrackSlots = [],
      rtcConfig,
      iceRecovery = false,
      pairRecovery = true,
      iceServersProvider,
      iceServersRefreshMarginMs,
      audioOnly = false,
      dataChannel = false,
      dataChannelLabel = 'data',
      startTimeoutMs = 8000,
      connectedTimeoutMs = 0,
      dataChannelOpenTimeoutMs = dataChannel ? 10000 : 0,
      dataChannelRequired = undefined,
      memberCapacity = options.maxPeers ?? Infinity,
      presenceData = undefined,
      autoJoin = true,
      autoDisposeWhenAlone = false,
      signal = null,
      onMemberStream = null,
      onMemberTrack = null,
      onMemberJoined = null,
      onMemberLeft = null,
      onMemberStreamRemoved = null,
      onMemberStateChange = null,
      onAlone = null,
      onMembersChanged = null,
      onStateChange = null,
      onPeerStream = null,
      onPeerTrack = null,
      onPeerJoined = null,
      onPeerLeft = null,
      onFull = null,
      onLocalStream = null,
      onDataChannel = null,
      onDataChannelOpen = null,
      onDataChannelMessage = null,
      onDataChannelClose = null,
      onIceReconnecting = null,
      onIceReconnected = null,
      onIceReconnectFailed = null,
      onPairReconnecting = null,
      onPairReconnected = null,
      onPairReconnectFailed = null,
      onPeerConnection = null,
      onError = null,
    } = options;

    if (!peerId) throw new Error('P2PRoom: peerId is required');
    if (!signaling && !createSignaling) {
      throw new Error('P2PRoom: signaling or createSignaling is required');
    }
    if (signaling && createSignaling) {
      throw new Error('P2PRoom: pass either signaling or createSignaling');
    }
    if (localStream && getLocalStream) {
      throw new Error('P2PRoom: pass either localStream or getLocalStream');
    }
    if (createSignaling && !roomId) {
      throw new Error('P2PRoom: roomId is required with createSignaling');
    }
    if (
      typeof memberCapacity !== 'number' ||
      Number.isNaN(memberCapacity) ||
      memberCapacity <= 0
    ) {
      throw new Error('P2PRoom: memberCapacity must be a positive number');
    }
    if (presenceData !== undefined) {
      assertPresenceData(presenceData, 'P2PRoom');
    }

    this.signaling = signaling ? createRoomSignaling(signaling) : null;
    this._createSignaling = createSignaling;
    this._signalingPromise = null;
    this.roomId = roomId;
    this.peerId = peerId;
    this.localStream = localStream;
    this._getLocalStream = getLocalStream;
    this._localStreamPromise = null;
    this._ownsLocalStream = false;
    this._ownedLocalTracks = new Set();
    this._localTrackSlots = new Map(
      normalizeLocalTrackSlots(localTrackSlots, 'P2PRoom').map((slot) => [
        slot.id,
        slot,
      ]),
    );
    this._localTrackSlotVersion = 0;
    if (
      this._localTrackSlots.size > 0 &&
      !this.localStream &&
      !getLocalStream
    ) {
      this.localStream = new MediaStream();
    }
    this._syncAllSlotTracksToLocalStream();
    this.rtcConfig = rtcConfig;
    this.iceRecovery = iceRecovery;
    this.pairRecovery = pairRecovery;
    this._pairRecoveryOptions = normalizePairRecoveryOptions(pairRecovery);
    this._iceServersManager = createIceServersManager({
      rtcConfig: rtcConfig ?? defaultRtcConfig,
      provider: iceServersProvider,
      refreshMarginMs: iceServersRefreshMarginMs,
      onError: (error) =>
        this._emit('error', {
          peerId: this.peerId,
          memberId: this.peerId,
          error,
          phase: 'ice-servers-refresh',
        }),
    });
    this.audioOnly = audioOnly;
    this.dataChannel = dataChannel;
    this.dataChannelLabel = dataChannelLabel;
    this.startTimeoutMs = startTimeoutMs;
    this.connectedTimeoutMs = connectedTimeoutMs;
    this.dataChannelOpenTimeoutMs = dataChannelOpenTimeoutMs;
    this.dataChannelRequired = dataChannelRequired;
    this.memberCapacity = memberCapacity;
    this.maxPeers = memberCapacity;
    this._presenceData = presenceData;
    this.autoJoin = autoJoin;
    this.autoDisposeWhenAlone = autoDisposeWhenAlone;
    this.signal = signal;

    /** @type {Map<string, import('./session.js').P2PSession>} one entry per connected remote peer */
    this.pairs = new Map();
    this.remoteStreams = new Map();
    this._remoteMemberStreamEntries = new Map();
    this.dataChannels = new Map();
    this._controllers = new Map();
    this._memberTransports = new Map();
    this._pairCleanups = new Map();
    this._dataChannelCleanups = new Map();
    this._memberStates = new Map();
    this._joinedMembers = new Set();
    this._pairRecovery = new Map();
    this._memberTokens = new Map();
    this._attemptSeq = 0;
    this._syncVersion = 0;
    this._cleanups = [];
    this._listenerMap = new Map();
    this._memberIds = [];
    this._memberPresence = [];
    this._presenceSeen = false;
    this._presenceWaiters = new Set();
    this._state = 'watching';
    this._joinPromise = null;
    this._leavePromise = null;
    this._disposePromise = null;
    this._joinStarted = false;
    this._joined = false;
    // Set when signaling.leave() failed; dispose() retries it once.
    this._leavePending = false;
    this._presenceHeartbeatTimer = null;
    this._hadRemoteMembers = false;

    // Map each on<Event> option to its event name. Iterated below to register
    // handlers; add new events here rather than as another `if` branch.
    // Note: onStateChange maps to the lowercase 'statechange' event, and the
    // peer* names are deprecated aliases retained for backwards compatibility.
    const handlers = [
      ['memberStream', onMemberStream],
      ['memberTrack', onMemberTrack],
      ['memberJoined', onMemberJoined],
      ['memberLeft', onMemberLeft],
      ['memberStreamRemoved', onMemberStreamRemoved],
      ['memberStateChange', onMemberStateChange],
      ['alone', onAlone],
      ['membersChanged', onMembersChanged],
      ['statechange', onStateChange],
      ['peerStream', onPeerStream],
      ['peerTrack', onPeerTrack],
      ['peerJoined', onPeerJoined],
      ['peerLeft', onPeerLeft],
      ['full', onFull],
      ['localStream', onLocalStream],
      ['dataChannel', onDataChannel],
      ['dataChannelOpen', onDataChannelOpen],
      ['dataChannelMessage', onDataChannelMessage],
      ['dataChannelClose', onDataChannelClose],
      ['iceReconnecting', onIceReconnecting],
      ['iceReconnected', onIceReconnected],
      ['iceReconnectFailed', onIceReconnectFailed],
      ['pairReconnecting', onPairReconnecting],
      ['pairReconnected', onPairReconnected],
      ['pairReconnectFailed', onPairReconnectFailed],
      ['peerConnection', onPeerConnection],
      ['error', onError],
    ];
    for (const [event, handler] of handlers) {
      if (handler) this._cleanups.push(this.on(event, handler));
    }

    this.ready = this._start();
  }

  get members() {
    return [...this._memberIds];
  }

  get memberPresence() {
    return this._memberPresence.map(clonePresenceMember);
  }

  get memberCount() {
    return this._memberIds.length;
  }

  get remoteMemberStreams() {
    const streams = [];
    const seen = new Set();
    const addStream = (memberId) => {
      if (seen.has(memberId)) return;
      const stream = this.remoteStreams.get(memberId);
      if (!stream) return;
      const previous = this._remoteMemberStreamEntries.get(memberId);
      const entry =
        previous?.stream === stream ? previous : { memberId, stream };
      this._remoteMemberStreamEntries.set(memberId, entry);
      streams.push(entry);
      seen.add(memberId);
    };

    for (const memberId of this._memberIds) {
      addStream(memberId);
    }

    for (const memberId of this.remoteStreams.keys()) {
      if (!seen.has(memberId)) addStream(memberId);
    }

    return streams;
  }

  get isFull() {
    return this._isFull();
  }

  get state() {
    return toPublicState(this._state);
  }

  dispose() {
    if (this._disposePromise) return this._disposePromise;
    if (this._state === 'closed') return Promise.resolve();

    const pendingJoin = this._joinPromise;
    const pendingLeave = this._leavePromise;
    this._setState('closed');

    this._stopPresenceHeartbeat();
    for (const cleanup of this._cleanups.splice(0)) cleanup();
    this._closeAllPeers({ emitLeft: false });
    this._iceServersManager?.dispose();
    this._hadRemoteMembers = false;
    this._releaseOwnedLocalStream();

    this._disposePromise = (async () => {
      await Promise.allSettled([pendingJoin, pendingLeave].filter(Boolean));
      const signaling = this.signaling;
      const shouldLeave =
        this._joinStarted || this._joined || this._leavePending;
      try {
        if (shouldLeave && signaling) {
          await Promise.resolve(signaling.leave(this.peerId));
        }
      } finally {
        this._joinStarted = false;
        this._joined = false;
        this._leavePending = false;
        await Promise.resolve(signaling?.close?.());
      }
    })();
    return this._disposePromise;
  }

  on(type, callback) {
    const handler = (event) => callback(event.detail, event);
    this._trackListener(type, callback, handler);
    this.addEventListener(type, handler);
    return () => {
      this.removeEventListener(type, handler);
      this._forgetListener(type, callback, handler);
    };
  }

  off(type, callback) {
    const handlers = this._listenerMap.get(type)?.get(callback);
    if (handlers) {
      for (const handler of handlers) this.removeEventListener(type, handler);
      this._listenerMap.get(type)?.delete(callback);
      return;
    }
    this.removeEventListener(type, callback);
  }

  join(data) {
    if (this._state === 'closed') {
      return Promise.reject(new Error('P2PRoom.join: room is closed'));
    }
    if (data !== undefined) {
      assertPresenceData(data, 'P2PRoom.join');
      this._presenceData = data;
    }
    if (this._state === 'active') {
      return data === undefined ? Promise.resolve() : this.setPresenceData(data);
    }
    if (this._joinPromise) return this._joinPromise;

    this._joinPromise = this._join();
    this._joinPromise.then(
      () => {
        this._joinPromise = null;
      },
      () => {
        this._joinPromise = null;
      },
    );
    return this._joinPromise;
  }

  async setPresenceData(data) {
    assertPresenceData(data, 'P2PRoom.setPresenceData');
    this._presenceData = data;
    if (this._state === 'closed') {
      throw new Error('P2PRoom.setPresenceData: room is closed');
    }
    if (!this._joined) return;

    const signaling = await this._ensureSignaling();
    if (typeof signaling.updatePresenceData === 'function') {
      await Promise.resolve(signaling.updatePresenceData(this.peerId, data));
      return;
    }
    if (typeof signaling.refreshPresence === 'function') {
      await Promise.resolve(signaling.refreshPresence(this.peerId, data));
      return;
    }
    throw new Error(
      'P2PRoom.setPresenceData: signaling does not support presence data updates',
    );
  }

  /**
   * Replace one reserved local publication slot on every active room pair.
   * The room commits the desired track even if individual pairs fail, so the
   * same call can be retried and members joining later receive the new track.
   */
  async setLocalTrack(slotId, track) {
    if (this._state === 'closed') {
      throw new Error('P2PRoom.setLocalTrack: room is closed');
    }
    const slot = this._localTrackSlots.get(slotId);
    if (!slot) {
      throw new Error(`P2PRoom.setLocalTrack: unknown slot "${slotId}"`);
    }
    const nextTrack = track ?? null;
    assertLocalTrackKind(slotId, slot.kind, nextTrack, 'P2PRoom.setLocalTrack');

    const previousTrack = slot.track;
    slot.track = nextTrack;
    this._localTrackSlotVersion += 1;
    this._syncSlotTrackToLocalStream(previousTrack, nextTrack);

    const pairs = [...this.pairs];
    const results = await Promise.allSettled(
      pairs.map(async ([memberId, pair]) => {
        await pair.setLocalTrack(slotId, nextTrack);
        return memberId;
      }),
    );
    const failures = results.flatMap((result, index) =>
      result.status === 'rejected'
        ? [{ memberId: pairs[index][0], error: result.reason }]
        : [],
    );
    if (failures.length > 0) {
      throw new LocalTrackReplacementError(slotId, failures);
    }
  }

  leave() {
    if (this._state === 'closed') return Promise.resolve();
    if (this._state === 'watching') return Promise.resolve();
    if (this._leavePromise) return this._leavePromise;

    this._leavePromise =
      this._state === 'joining' && this._joinPromise
        ? this._leaveAfterJoin()
        : this._leave();
    this._leavePromise.then(
      () => {
        this._leavePromise = null;
      },
      () => {
        this._leavePromise = null;
      },
    );
    return this._leavePromise;
  }

  async _start() {
    if (this.signal?.aborted) throw createAbortError();
    await this._ensureSignaling();
    if (this._state === 'closed' || this.signal?.aborted) {
      throw createAbortError();
    }
    const cleanup = this.signaling.onPeers((snapshot) => {
      const { members: memberPresence, explicitlyLeft } =
        normalizePresenceSnapshot(snapshot);
      const memberIds = memberPresence.map((member) => member.memberId);
      const previousRemoteMemberIds = this._memberIds.filter(
        (memberId) => memberId !== this.peerId,
      );
      const nextMemberIds = new Set(memberIds);
      const departureReasons = new Map(
        previousRemoteMemberIds
          .filter((memberId) => !nextMemberIds.has(memberId))
          .map((memberId) => [
            memberId,
            explicitlyLeft.has(memberId) ? 'left' : 'dropped',
          ]),
      );
      if (!this._presenceSeen) {
        this._presenceSeen = true;
        for (const waiter of this._presenceWaiters) waiter();
        this._presenceWaiters.clear();
      }
      this._setMembers(memberPresence);
      if (
        (this._state === 'watching' || this._state === 'joining') &&
        this._isFull(memberIds)
      ) {
        this._emitFull(memberIds);
      }
      this._syncMembers(memberIds, departureReasons);
    });
    if (typeof cleanup === 'function') this._cleanups.push(cleanup);

    let abortPromise = null;
    if (this.signal) {
      abortPromise = new Promise((_, reject) => {
        const abortHandler = () => {
          void this.dispose().catch(() => {});
          reject(createAbortError());
        };
        this.signal.addEventListener('abort', abortHandler, { once: true });
        this._cleanups.push(() => {
          this.signal.removeEventListener('abort', abortHandler);
        });
      });
    }

    if (!this.autoJoin) {
      abortPromise?.catch(() => {});
      return;
    }
    const joinPromise = this.join();
    if (abortPromise) await Promise.race([joinPromise, abortPromise]);
    else await joinPromise;

    if (this._state === 'closed' || this.signal?.aborted) {
      throw createAbortError();
    }
  }

  async _join() {
    if (this._state === 'leaving' && this._leavePromise) {
      await this._leavePromise;
    }
    if (this._state === 'closed') {
      throw new Error('P2PRoom.join: room is closed');
    }
    if (this._state === 'active') return;
    // Capacity is evaluated against backend presence. Adapters must emit an
    // initial onPeers snapshot to watchers; if it hasn't arrived yet, wait
    // briefly rather than joining blind against an empty member list. Only
    // yield when the wait can matter — unlimited rooms and rooms with a
    // snapshot keep the synchronous join path.
    if (!this._presenceSeen && Number.isFinite(this.memberCapacity)) {
      await this._awaitPresenceSnapshot();
      if (this._state === 'closed') {
        throw new Error('P2PRoom.join: room is closed');
      }
      if (this.signal?.aborted) throw createAbortError();
    }
    if (this._isFull()) {
      this._emitFull();
      throw createRoomFullError();
    }

    this._setState('joining');
    this._joinStarted = true;
    try {
      await this._ensureLocalStream();
    } catch (error) {
      this._joinStarted = false;
      if (this._state !== 'closed') this._setState('watching');
      throw error;
    }
    if (this._state === 'closed' || this.signal?.aborted) {
      this._joinStarted = false;
      this._releaseOwnedLocalStream();
      if (this._state !== 'closed') this._setState('watching');
      throw createAbortError();
    }
    let signaling;
    try {
      signaling = await this._ensureSignaling();
      if (this._state === 'closed' || this.signal?.aborted) {
        throw createAbortError();
      }
      await Promise.resolve(signaling.join(this.peerId, this._presenceData));
    } catch (error) {
      this._joinStarted = false;
      this._releaseOwnedLocalStream();
      if (this._state !== 'closed') this._setState('watching');
      throw error;
    }
    this._joined = true;
    if (this._state === 'closed' || this.signal?.aborted) {
      try {
        await this._signalingLeave(signaling);
      } catch (_) {
        // Best-effort cleanup; preserve the abort outcome below.
      } finally {
        this._joinStarted = false;
        this._joined = false;
        this._releaseOwnedLocalStream();
        if (this._state !== 'closed') this._setState('watching');
      }
      throw createAbortError();
    }
    if (this._state !== 'joining') return;
    if (this._isFull()) {
      try {
        await this._signalingLeave(signaling);
      } catch (_) {
        // Best-effort cleanup; preserve the room-full outcome below.
      } finally {
        this._joinStarted = false;
        this._joined = false;
        if (this._state !== 'closed') this._setState('watching');
        this._releaseOwnedLocalStream();
      }
      this._emitFull();
      throw createRoomFullError();
    }
    this._setState('active');
    this._startPresenceHeartbeat(signaling);
    this._syncMembers(this._memberIds);
  }

  async _leave() {
    this._setState('leaving');
    const shouldLeave = this._joined || this._joinStarted;
    try {
      if (shouldLeave) {
        const signaling = await this._ensureSignaling();
        await this._signalingLeave(signaling);
      }
    } finally {
      this._closeAllPeers({ emitLeft: true, reason: 'left' });
      this._hadRemoteMembers = false;
      if (shouldLeave) {
        this._joinStarted = false;
        this._joined = false;
      }
      this._stopPresenceHeartbeat();
      this._releaseOwnedLocalStream();
      if (this._state !== 'closed') this._setState('watching');
    }
  }

  async _signalingLeave(signaling) {
    try {
      await Promise.resolve(signaling.leave(this.peerId));
      this._leavePending = false;
    } catch (error) {
      this._leavePending = true;
      throw error;
    }
  }

  _startPresenceHeartbeat(signaling) {
    this._stopPresenceHeartbeat();
    if (typeof signaling.refreshPresence !== 'function') return;

    this._presenceHeartbeatTimer = setInterval(() => {
      if (this._state !== 'active' || !this._joined) return;
      Promise.resolve()
        .then(() => signaling.refreshPresence(this.peerId, this._presenceData))
        .catch((error) => {
          if (this._state !== 'closed') {
            this._emit('error', { peerId: this.peerId, error });
          }
        });
    }, PRESENCE_HEARTBEAT_MS);
  }

  _stopPresenceHeartbeat() {
    if (this._presenceHeartbeatTimer == null) return;
    clearInterval(this._presenceHeartbeatTimer);
    this._presenceHeartbeatTimer = null;
  }

  async _leaveAfterJoin() {
    this._setState('leaving');
    await this._joinPromise.catch(() => {});
    if (this._state !== 'closed') await this._leave();
  }

  _syncMembers(memberIds, departureReasons = new Map()) {
    if (this._state !== 'active') return;
    // Listeners fired while connecting or closing members can close the room
    // or deliver a newer presence snapshot; stop as soon as this pass is stale.
    const syncVersion = ++this._syncVersion;
    const isStale = () =>
      this._state !== 'active' || this._syncVersion !== syncVersion;
    const allowedMemberIds = this._allowedMemberIds(memberIds);
    const remoteMemberIds = new Set(
      allowedMemberIds.filter((id) => id !== this.peerId),
    );
    for (const memberId of remoteMemberIds) {
      if (isStale()) return;
      this._connectMember(memberId);
    }
    if (isStale()) return;
    const managedMemberIds = new Set([
      ...this.pairs.keys(),
      ...this._controllers.keys(),
      ...this._memberStates.keys(),
      ...this._pairRecovery.keys(),
    ]);
    for (const memberId of managedMemberIds) {
      if (isStale()) return;
      if (!remoteMemberIds.has(memberId)) {
        this._closeMember(memberId, {
          reason: departureReasons.get(memberId) ?? 'dropped',
        });
      }
    }
    if (isStale()) return;
    this._updateAloneState(remoteMemberIds.size, departureReasons);
  }

  _updateAloneState(remoteCount, departureReasons) {
    if (remoteCount > 0) {
      this._hadRemoteMembers = true;
      return;
    }
    // Only fire on the transition from having remote members to none, so
    // joining an empty room does not immediately emit `alone` / auto-close.
    if (!this._hadRemoteMembers) return;
    this._hadRemoteMembers = false;
    const reasons = [...departureReasons.values()];
    const reason =
      reasons.length > 0 && reasons.every((value) => value === 'left')
        ? 'left'
        : 'dropped';
    this._emitAlone(reason);
    if (this.autoDisposeWhenAlone) {
      void this.dispose().catch(() => {});
    }
  }

  _connectMember(
    remoteMemberId,
    {
      force = false,
      initialOffer = null,
      requestRebuild = false,
      propagateRejection = false,
    } = {},
  ) {
    if (this._state !== 'active') {
      return propagateRejection
        ? Promise.reject(new Error('P2PRoom.reconnectMember: room is not joined'))
        : null;
    }
    if (
      !force &&
      (this.pairs.has(remoteMemberId) ||
        this._controllers.has(remoteMemberId) ||
        this._memberStates.has(remoteMemberId))
    ) {
      return null;
    }

    // Every newer attempt or teardown replaces the member token (and aborts
    // this attempt's controller), so one token check covers both.
    const token = this._nextMemberToken(remoteMemberId);
    const isCurrent = () => this._isCurrentAttempt(remoteMemberId, token);
    const fail = (error) =>
      this._handleConnectFailure(
        remoteMemberId,
        token,
        error,
        propagateRejection,
      );
    const superseded = () =>
      propagateRejection ? Promise.reject(createAbortError()) : null;

    const controller = new AbortController();
    const role = this.peerId < remoteMemberId ? 'initiator' : 'joiner';
    let transport;
    try {
      transport = this._ensureMemberTransport(remoteMemberId, role);
    } catch (error) {
      return fail(error);
    }
    const pairSignaling = transport.pairSignaling;
    const hasInitialOffer = Boolean(
      initialOffer ?? transport.pendingInitialOffer,
    );
    const sessionSignaling = this._createSessionSignaling(
      transport,
      initialOffer,
    );
    const createSession =
      role === 'initiator' ? startP2PSession : joinP2PSession;
    const initialLocalTrackSlotVersion = this._localTrackSlotVersion;

    this._controllers.set(remoteMemberId, controller);
    if (!this._joinedMembers.has(remoteMemberId)) {
      this._joinedMembers.add(remoteMemberId);
      this._emitMemberJoined(remoteMemberId);
      if (!isCurrent()) return superseded();
    }
    if (!this._pairRecovery.get(remoteMemberId)?.active) {
      this._setMemberState(remoteMemberId, 'connecting');
      if (!isCurrent()) return superseded();
    }

    const sessionOptions = {
      signaling: sessionSignaling,
      localStream: this.localStream,
      localTrackSlots: this._snapshotLocalTrackSlots(),
      rtcConfig: this.rtcConfig,
      iceRecovery: this.iceRecovery,
      _iceServersManager: this._iceServersManager,
      audioOnly: this.audioOnly,
      dataChannel: this.dataChannel,
      dataChannelLabel: this.dataChannelLabel,
      startTimeoutMs: this.startTimeoutMs,
      connectedTimeoutMs: this.connectedTimeoutMs,
      dataChannelOpenTimeoutMs: this.dataChannelOpenTimeoutMs,
      signal: controller.signal,
      onRemoteStream: ({ stream, track, event }) => {
        if (!isCurrent()) return;
        this.remoteStreams.set(remoteMemberId, stream);
        this._emitMemberStream({
          memberId: remoteMemberId,
          stream,
          track,
          event,
        });
      },
      onRemoteTrack: ({ stream, track, event }) => {
        if (!isCurrent()) return;
        this._emitMemberTrack({
          memberId: remoteMemberId,
          stream,
          track,
          event,
        });
      },
      onDataChannel: ({ channel }) => {
        if (!isCurrent()) return;
        this._bindDataChannel(remoteMemberId, channel);
      },
    };
    if (this.dataChannelRequired !== undefined) {
      sessionOptions.dataChannelRequired = this.dataChannelRequired;
    }

    let sessionPromise;
    try {
      sessionPromise = createSession(sessionOptions);
    } catch (error) {
      return fail(error);
    }

    // Ask a stale remote initiator to rebuild once the fresh joiner session
    // has subscribed to offers and candidates, unless this attempt is already
    // answering a fresh offer. If the request cannot be sent, no offer will
    // come, so fail the attempt instead of waiting on the startup timeout.
    if (
      role === 'joiner' &&
      requestRebuild &&
      !hasInitialOffer &&
      typeof pairSignaling.sendIceRestartRequest === 'function'
    ) {
      const rebuildRequest = Promise.resolve().then(() => {
        if (!isCurrent()) return;
        return pairSignaling.sendIceRestartRequest({
          requestId: createRequestId(),
          rebuild: true,
        });
      });
      const startingSession = sessionPromise;
      // Whichever settles first decides the attempt. A session that finishes
      // starting after the request failed belongs to a torn-down attempt and
      // nothing else holds it, so dispose it here.
      sessionPromise = new Promise((resolve, reject) => {
        let settled = false;
        startingSession.then(
          (pair) => {
            if (settled) {
              pair.dispose();
              return;
            }
            settled = true;
            resolve(pair);
          },
          (error) => {
            if (settled) return;
            settled = true;
            reject(error);
          },
        );
        rebuildRequest.catch((error) => {
          if (settled) return;
          settled = true;
          reject(error);
        });
      });
    }

    return sessionPromise
      .then(async (pair) => {
        if (!isCurrent()) {
          pair.dispose();
          if (propagateRejection) throw createAbortError();
          return;
        }
        try {
          let appliedVersion = initialLocalTrackSlotVersion;
          while (appliedVersion !== this._localTrackSlotVersion) {
            const targetVersion = this._localTrackSlotVersion;
            for (const slot of this._localTrackSlots.values()) {
              await pair.setLocalTrack(slot.id, slot.track);
            }
            appliedVersion = targetVersion;
          }
        } catch (error) {
          pair.dispose();
          throw error;
        }
        // The member may have left during slot catch-up; _closeMember found
        // no pair to dispose then, so dispose it here instead of registering.
        if (!isCurrent()) {
          pair.dispose();
          if (propagateRejection) throw createAbortError();
          return;
        }

        this.pairs.set(remoteMemberId, pair);
        this._controllers.delete(remoteMemberId);
        this._bindPairLifecycle(remoteMemberId, pair, role, token);
        this._emit('peerConnection', {
          memberId: remoteMemberId,
          peerConnection: pair.peerConnection,
        });
        if (!isCurrent()) {
          if (propagateRejection) throw createAbortError();
          return;
        }
        if (pair.dataChannel) {
          this._bindDataChannel(remoteMemberId, pair.dataChannel);
        }
        const registrationError = this._syncRegisteredPairState(
          remoteMemberId,
          pair,
        );
        if (registrationError && propagateRejection) {
          throw registrationError;
        }
      })
      .catch(fail);
  }

  _handleConnectFailure(remoteMemberId, token, error, propagateRejection) {
    if (this._memberTokens.get(remoteMemberId) === token) {
      if (this._state !== 'closed') {
        this._emit('error', {
          peerId: remoteMemberId,
          memberId: remoteMemberId,
          error,
        });
      }
      // An error listener may have started a new attempt or closed the room.
      if (this._isCurrentAttempt(remoteMemberId, token)) {
        this._handlePairFailure(remoteMemberId, {
          reason: 'start-failed',
          error,
        });
      } else if (this._memberTokens.get(remoteMemberId) === token) {
        this._teardownMemberSession(remoteMemberId);
      }
    }
    return propagateRejection ? Promise.reject(error) : null;
  }

  _isCurrentAttempt(memberId, token) {
    return (
      this._state === 'active' && this._memberTokens.get(memberId) === token
    );
  }

  _ensureMemberTransport(remoteMemberId, role) {
    const existing = this._memberTransports.get(remoteMemberId);
    if (existing) return existing;

    const pairSignaling = this.signaling.createPeerSignaling({
      localPeerId: this.peerId,
      remotePeerId: remoteMemberId,
    });
    const transport = {
      pairSignaling,
      role,
      ready: false,
      activeOfferCallback: null,
      activeRestartCallback: null,
      appliedOfferSdp: null,
      pendingInitialOffer: null,
      retiredOfferIds: new Set(),
      failedOfferSdps: new Set(),
      handledRebuildRequestIds: new Set(),
    };
    this._memberTransports.set(remoteMemberId, transport);

    try {
      if (role === 'joiner') {
        let subscribing = true;
        const replayedOffers = [];
        pairSignaling.onOffer((offer) => {
          if (this._state !== 'active') return;
          if (subscribing) {
            if (offer) replayedOffers.push(offer);
            return;
          }
          this._handleJoinerOffer(remoteMemberId, transport, offer);
        });
        subscribing = false;
        if (replayedOffers.length > 0) {
          const latestOffer = replayedOffers[replayedOffers.length - 1];
          const latestId = getSdpIdentity(latestOffer?.sdp);
          for (const stale of replayedOffers.slice(0, -1)) {
            const staleId = getSdpIdentity(stale?.sdp);
            if (staleId && staleId !== latestId) {
              rememberBounded(transport.retiredOfferIds, staleId);
            }
          }
          transport.pendingInitialOffer = latestOffer;
        }
      }

      if (
        role === 'initiator' &&
        typeof pairSignaling.onIceRestartRequest === 'function'
      ) {
        pairSignaling.onIceRestartRequest((request) => {
          if (
            this._state !== 'active' ||
            !transport.ready ||
            this._memberTransports.get(remoteMemberId) !== transport
          ) {
            return;
          }
          if (request?.rebuild === true) {
            this._handleRemoteRebuildRequest(
              remoteMemberId,
              transport,
              request,
            );
            return;
          }
          transport.activeRestartCallback?.(request);
        });
      }
    } catch (error) {
      if (this._memberTransports.get(remoteMemberId) === transport) {
        this._memberTransports.delete(remoteMemberId);
      }
      transport.activeOfferCallback = null;
      transport.activeRestartCallback = null;
      this._closePairSignaling(remoteMemberId, pairSignaling);
      throw error;
    }

    transport.ready = true;
    return transport;
  }

  _createSessionSignaling(transport, initialOffer = null) {
    const { pairSignaling, role } = transport;
    const sessionSignaling = {
      ...pairSignaling,
      close() {},
    };

    if (role === 'joiner') {
      sessionSignaling.onOffer = (callback) => {
        transport.activeOfferCallback = callback;
        const offerToReplay = initialOffer ?? transport.pendingInitialOffer;
        transport.pendingInitialOffer = null;
        if (offerToReplay) {
          if (offerToReplay.sdp) transport.appliedOfferSdp = offerToReplay.sdp;
          callback(offerToReplay);
        }
        return () => {
          if (transport.activeOfferCallback === callback) {
            transport.activeOfferCallback = null;
          }
        };
      };
    }

    if (
      role === 'initiator' &&
      typeof pairSignaling.onIceRestartRequest === 'function'
    ) {
      sessionSignaling.onIceRestartRequest = (callback) => {
        transport.activeRestartCallback = callback;
        return () => {
          if (transport.activeRestartCallback === callback) {
            transport.activeRestartCallback = null;
          }
        };
      };
    }

    return sessionSignaling;
  }

  _handleJoinerOffer(remoteMemberId, transport, offer) {
    if (!offer || this._memberTransports.get(remoteMemberId) !== transport) {
      return;
    }
    const offerId = getSdpIdentity(offer.sdp);
    if (offerId && transport.retiredOfferIds.has(offerId)) {
      return;
    }
    // Ignore exact replays of an offer that already failed on this joiner;
    // ICE restarts (new SDP version/ufrag) and new remote PCs still apply.
    if (offer.sdp && transport.failedOfferSdps.has(offer.sdp)) {
      return;
    }

    if (!transport.activeOfferCallback) {
      this._handleRemoteReplaced(remoteMemberId, offer);
      return;
    }

    if (
      transport.appliedOfferSdp &&
      offer.sdp &&
      isDifferentRemotePeerConnection(transport.appliedOfferSdp, offer.sdp)
    ) {
      const previousId = getSdpIdentity(transport.appliedOfferSdp);
      if (previousId) rememberBounded(transport.retiredOfferIds, previousId);
      this._handleRemoteReplaced(remoteMemberId, offer);
      return;
    }

    if (offer.sdp) transport.appliedOfferSdp = offer.sdp;
    transport.activeOfferCallback(offer);
  }

  _bindPairLifecycle(remoteMemberId, pair, role, token) {
    const cleanups = [];
    const isCurrent = () => this._isCurrentAttempt(remoteMemberId, token);

    let offerWatchdogTimer = null;
    const clearOfferWatchdog = () => {
      if (offerWatchdogTimer != null) {
        clearTimeout(offerWatchdogTimer);
        offerWatchdogTimer = null;
      }
    };
    cleanups.push(clearOfferWatchdog);

    if (typeof pair.on === 'function') {
      cleanups.push(
        pair.on('iceReconnecting', (detail) => {
          if (!isCurrent()) return;
          this._setMemberState(remoteMemberId, 'reconnecting');
          this._emit('iceReconnecting', {
            ...detail,
            memberId: remoteMemberId,
            peerId: remoteMemberId,
          });
        }),
      );
      cleanups.push(
        pair.on('iceReconnected', (detail) => {
          if (!isCurrent()) return;
          clearOfferWatchdog();
          this._markMemberConnected(remoteMemberId);
          this._emit('iceReconnected', {
            ...detail,
            memberId: remoteMemberId,
            peerId: remoteMemberId,
          });
        }),
      );
      cleanups.push(
        pair.on('iceReconnectFailed', (detail) => {
          if (!isCurrent()) return;
          this._emit('iceReconnectFailed', {
            ...detail,
            memberId: remoteMemberId,
            peerId: remoteMemberId,
          });
          if (!isCurrent()) return;
          this._handlePairFailure(remoteMemberId, {
            reason: 'ice-reconnect-failed',
            error:
              detail?.error ??
              createP2PError(
                `P2PRoom: ICE recovery failed for "${remoteMemberId}"`,
                P2P_ERROR_CODES.CONNECTION_FAILED,
              ),
          });
        }),
      );
      cleanups.push(
        pair.on('error', (detail) => {
          if (!isCurrent()) return;
          const error = detail?.error ?? detail;
          const phase = detail?.phase;
          this._emit('error', {
            peerId: remoteMemberId,
            memberId: remoteMemberId,
            error,
            ...(phase !== undefined ? { phase } : {}),
          });
        }),
      );
      cleanups.push(
        pair.on('connected', () => {
          if (!isCurrent()) return;
          clearOfferWatchdog();
          this._markMemberConnected(remoteMemberId);
        }),
      );
      cleanups.push(
        pair.on('disconnected', (detail) => {
          if (!isCurrent()) return;
          if (detail?.reason === 'failed' && !detail?.iceRecoveryScheduled) {
            this._handlePairFailure(remoteMemberId, {
              reason: 'connection-failed',
              error: createP2PError(
                `P2PRoom: connection failed for "${remoteMemberId}"`,
                P2P_ERROR_CODES.CONNECTION_FAILED,
              ),
            });
          } else if (
            detail?.reason === 'disconnected' &&
            !detail?.iceRecoveryScheduled
          ) {
            this._setMemberState(remoteMemberId, 'disconnected');
          }
        }),
      );
      cleanups.push(
        pair.on('statechange', ({ state }) => {
          if (!isCurrent()) return;
          if (state === PEER_STATES.CONNECTED) {
            clearOfferWatchdog();
            this._markMemberConnected(remoteMemberId);
          } else if (
            state === PEER_STATES.DISCONNECTED &&
            this._memberStates.get(remoteMemberId) !== 'reconnecting'
          ) {
            this._setMemberState(remoteMemberId, 'disconnected');
          }
        }),
      );
    }

    const pc = pair.peerConnection;
    if (
      role === 'initiator' &&
      this.startTimeoutMs > 0 &&
      pc?.signalingState === 'have-local-offer'
    ) {
      const onSignalingStateChange = () => {
        if (pc.signalingState !== 'have-local-offer') {
          clearOfferWatchdog();
        }
      };
      if (typeof pc.addEventListener === 'function') {
        pc.addEventListener('signalingstatechange', onSignalingStateChange);
        cleanups.push(() => {
          pc.removeEventListener(
            'signalingstatechange',
            onSignalingStateChange,
          );
        });
      }
      offerWatchdogTimer = setTimeout(() => {
        offerWatchdogTimer = null;
        if (!isCurrent() || pc.signalingState !== 'have-local-offer') return;
        const error = createP2PError(
          `P2PRoom: offer to "${remoteMemberId}" timed out without answer after ${this.startTimeoutMs}ms`,
          P2P_ERROR_CODES.START_TIMEOUT,
        );
        this._emit('error', {
          peerId: remoteMemberId,
          memberId: remoteMemberId,
          error,
        });
        if (!isCurrent()) return;
        this._handlePairFailure(remoteMemberId, {
          reason: 'start-failed',
          error,
        });
      }, this.startTimeoutMs);
    }

    this._pairCleanups.set(remoteMemberId, () => {
      for (const cleanup of cleanups.splice(0)) cleanup?.();
    });
  }

  _syncRegisteredPairState(remoteMemberId, pair) {
    if (pair.state === PEER_STATES.CONNECTED) {
      this._markMemberConnected(remoteMemberId);
    } else if (pair.state === PEER_STATES.FAILED) {
      if (pair._willScheduleIceRecovery?.()) {
        this._setMemberState(remoteMemberId, 'reconnecting');
        return null;
      }
      const error = createP2PError(
        `P2PRoom: connection failed for "${remoteMemberId}"`,
        P2P_ERROR_CODES.CONNECTION_FAILED,
      );
      this._handlePairFailure(remoteMemberId, {
        reason: 'connection-failed',
        error,
      });
      return error;
    } else if (pair.state === PEER_STATES.DISCONNECTED) {
      this._setMemberState(remoteMemberId, 'disconnected');
    } else if (!this._pairRecovery.get(remoteMemberId)?.active) {
      this._setMemberState(remoteMemberId, 'connecting');
    }
    return null;
  }

  _handlePairFailure(memberId, { reason, error }) {
    const { token } = this._teardownMemberSession(memberId, {
      recordFailedOffer: true,
    });
    // A teardown listener (dataChannelClose / memberStreamRemoved) may have
    // started a new attempt or closed the room; do not overwrite it.
    if (this._memberTokens.get(memberId) !== token) return;
    if (this._state !== 'active' || !this._isMemberPresent(memberId)) {
      this._clearRecoveryTimer(memberId);
      this._pairRecovery.delete(memberId);
      this._memberStates.delete(memberId);
      return;
    }

    const recovery = this._getRecoveryState(memberId);
    const options = this._pairRecoveryOptions;
    if (!options) {
      const wasActive = recovery.active;
      const attempts = recovery.attempt;
      const activeReason = recovery.reason ?? reason;
      recovery.active = false;
      this._clearRecoveryTimer(memberId);
      this._setMemberState(memberId, 'failed');
      if (
        wasActive &&
        this._isCurrentAttempt(memberId, token)
      ) {
        this._emit('pairReconnectFailed', {
          memberId,
          peerId: memberId,
          attempts,
          reason: activeReason,
          error,
        });
      }
      return;
    }

    if (!recovery.active) {
      recovery.active = true;
      recovery.attempt = 0;
      recovery.reason = reason;
      recovery.episodeStartedAt = Date.now();
    } else if (!recovery.reason) {
      recovery.reason = reason;
    }

    if (recovery.attempt >= options.maxAttempts) {
      const detail = {
        memberId,
        peerId: memberId,
        attempts: recovery.attempt,
        reason: recovery.reason ?? reason,
        error,
      };
      recovery.active = false;
      this._clearRecoveryTimer(memberId);
      this._setMemberState(memberId, 'failed');
      if (this._isCurrentAttempt(memberId, token)) {
        this._emit('pairReconnectFailed', detail);
      }
      return;
    }

    const attempt = recovery.attempt + 1;
    const nextDelayMs = Math.min(
      options.initialBackoffMs * options.backoffFactor ** (attempt - 1),
      options.maxBackoffMs,
    );
    recovery.attempt = attempt;
    const episodeReason = recovery.reason ?? reason;
    this._setMemberState(memberId, 'reconnecting');
    if (!this._isCurrentAttempt(memberId, token)) {
      return;
    }
    this._emit('pairReconnecting', {
      memberId,
      peerId: memberId,
      attempt,
      maxAttempts: options.maxAttempts,
      reason: episodeReason,
      nextDelayMs,
    });
    if (!this._isCurrentAttempt(memberId, token)) {
      return;
    }

    const role = this.peerId < memberId ? 'initiator' : 'joiner';
    this._clearRecoveryTimer(memberId);
    recovery.timer = setTimeout(() => {
      recovery.timer = null;
      if (
        !this._isCurrentAttempt(memberId, token) ||
        !this._isMemberPresent(memberId)
      ) {
        return;
      }
      void this._connectMember(memberId, {
        force: true,
        requestRebuild: role === 'joiner',
      });
    }, nextDelayMs);
  }

  _handleRemoteReplaced(remoteMemberId, offer) {
    if (this._state !== 'active' || !this._isMemberPresent(remoteMemberId)) {
      return;
    }
    void this._startRebuildNow(remoteMemberId, {
      reason: 'remote-replaced',
      initialOffer: offer,
      requestRebuild: false,
    });
  }

  _handleRemoteRebuildRequest(remoteMemberId, transport, request) {
    const requestId = request?.requestId;
    if (
      this._state !== 'active' ||
      typeof requestId !== 'string' ||
      !requestId
    ) {
      return;
    }
    if (transport.handledRebuildRequestIds.has(requestId)) return;
    rememberBounded(transport.handledRebuildRequestIds, requestId);
    if (!this._isMemberPresent(remoteMemberId)) return;

    void this._startRebuildNow(remoteMemberId, {
      reason: 'remote-replaced',
      requestRebuild: false,
    });
  }

  _startRebuildNow(
    memberId,
    { reason, initialOffer = null, requestRebuild = false },
  ) {
    // Manual reconnects and remote rebuilds of a healthy pair start a fresh
    // budget. Remote rebuilds during recovery replace the pending retry or use
    // the next attempt, and after recovery gave up they get one final attempt,
    // so two peers cannot keep resetting each other's budget.
    const maxAttempts = this._pairRecoveryOptions?.maxAttempts ?? 1;
    const previous = this._pairRecovery.get(memberId);
    const gaveUp = this._memberStates.get(memberId) === 'failed';
    const freshBudget = reason === 'manual' || (!previous?.active && !gaveUp);
    let attempt;
    if (freshBudget) {
      attempt = 1;
    } else if (previous?.active) {
      if (previous.timer != null) attempt = previous.attempt;
      else if (previous.attempt < maxAttempts) attempt = previous.attempt + 1;
      else return null; // the last attempt is still in flight
    } else {
      if (previous?.finalRemoteAttemptUsed) return null;
      attempt = maxAttempts;
    }

    this._clearRecoveryTimer(memberId);
    const { token } = this._teardownMemberSession(memberId, {
      pendingInitialOffer: initialOffer ?? undefined,
    });
    const superseded = () =>
      reason === 'manual' ? Promise.reject(createAbortError()) : null;
    if (!this._isCurrentAttempt(memberId, token)) return superseded();

    const recovery = this._getRecoveryState(memberId);
    if (freshBudget || !recovery.active) {
      recovery.reason = reason;
      recovery.episodeStartedAt = Date.now();
      recovery.finalRemoteAttemptUsed = !freshBudget;
    }
    recovery.active = true;
    recovery.attempt = attempt;

    this._setMemberState(memberId, 'reconnecting');
    if (!this._isCurrentAttempt(memberId, token)) return superseded();
    this._emit('pairReconnecting', {
      memberId,
      peerId: memberId,
      attempt,
      maxAttempts,
      reason: recovery.reason,
      nextDelayMs: 0,
    });
    if (!this._isCurrentAttempt(memberId, token)) return superseded();

    return this._connectMember(memberId, {
      force: true,
      initialOffer,
      requestRebuild,
      propagateRejection: reason === 'manual',
    });
  }



  _markMemberConnected(memberId) {
    const token = this._memberTokens.get(memberId);
    const recovery = this._pairRecovery.get(memberId);
    let reconnectedDetail = null;
    if (recovery) {
      if (recovery.active) {
        reconnectedDetail = {
          memberId,
          peerId: memberId,
          attempt: recovery.attempt,
          durationMs: Math.max(0, Date.now() - recovery.episodeStartedAt),
          reason: recovery.reason ?? 'start-failed',
        };
      }
      recovery.active = false;
      recovery.attempt = 0;
      recovery.reason = null;
      recovery.finalRemoteAttemptUsed = false;
      this._clearRecoveryTimer(memberId);
    }
    this._setMemberState(memberId, 'connected');
    if (
      reconnectedDetail &&
      this._isCurrentAttempt(memberId, token)
    ) {
      this._emit('pairReconnected', reconnectedDetail);
    }
  }

  _setMemberState(memberId, nextState) {
    const previous = this._memberStates.get(memberId) ?? null;
    if (previous === nextState) return;
    this._memberStates.set(memberId, nextState);
    this._emit('memberStateChange', {
      memberId,
      state: nextState,
      previous,
    });
  }

  _getRecoveryState(memberId) {
    let state = this._pairRecovery.get(memberId);
    if (!state) {
      state = {
        attempt: 0,
        active: false,
        reason: null,
        episodeStartedAt: 0,
        timer: null,
        finalRemoteAttemptUsed: false,
      };
      this._pairRecovery.set(memberId, state);
    }
    return state;
  }

  _clearRecoveryTimer(memberId) {
    const state = this._pairRecovery.get(memberId);
    if (state?.timer != null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  _nextMemberToken(memberId) {
    const next = ++this._attemptSeq;
    this._memberTokens.set(memberId, next);
    return next;
  }

  _isMemberPresent(memberId) {
    if (memberId === this.peerId) return false;
    return this._allowedMemberIds(this._memberIds).includes(memberId);
  }

  async _ensureSignaling() {
    if (this.signaling) return this.signaling;
    if (!this._signalingPromise) {
      this._signalingPromise = Promise.resolve()
        .then(() => {
          log(`[Room] createSignaling({ roomId: ${this.roomId})`);
          return this._createSignaling({ roomId: this.roomId });
        })
        .then((signaling) => createRoomSignaling(signaling))
        .catch((error) => {
          this._signalingPromise = null;
          throw error;
        });
    }

    const signaling = await this._signalingPromise;
    if (this._state === 'closed') {
      try {
        Promise.resolve(signaling.close?.()).catch(() => {});
      } catch (_) {}
      throw createAbortError();
    }
    this.signaling = signaling;
    return signaling;
  }

  async _ensureLocalStream() {
    if (this.localStream || !this._getLocalStream) return this.localStream;
    if (!this._localStreamPromise) {
      this._localStreamPromise = Promise.resolve()
        .then(() => this._getLocalStream())
        .catch((error) => {
          throw createLocalStreamError(error);
        })
        .then((stream) => {
          if (!stream && this._localTrackSlots.size === 0) return null;
          stream ??= new MediaStream();
          if (this._state === 'closed' || this.signal?.aborted) {
            stopStream(stream);
            throw createAbortError();
          }
          this.localStream = stream;
          this._ownsLocalStream = true;
          this._ownedLocalTracks = new Set(stream.getTracks());
          this._syncAllSlotTracksToLocalStream();
          this._emit('localStream', { stream });
          return stream;
        })
        .finally(() => {
          this._localStreamPromise = null;
        });
    }
    return this._localStreamPromise;
  }

  _releaseOwnedLocalStream() {
    if (!this._ownsLocalStream) return;

    const tracksToStop = new Set([
      ...this.localStream.getTracks(),
      ...this._ownedLocalTracks,
    ]);
    for (const slot of this._localTrackSlots.values()) {
      if (this._ownedLocalTracks.has(slot.track)) {
        slot.track = null;
      } else if (slot.track) {
        tracksToStop.delete(slot.track);
      }
    }
    for (const track of tracksToStop) track.stop();
    this._ownedLocalTracks.clear();
    this.localStream = null;
    this._ownsLocalStream = false;
  }

  _snapshotLocalTrackSlots() {
    return [...this._localTrackSlots.values()].map((slot) => ({ ...slot }));
  }

  _syncAllSlotTracksToLocalStream() {
    if (!this.localStream) return;
    const currentTracks = new Set(this.localStream.getTracks());
    for (const { track } of this._localTrackSlots.values()) {
      if (track && !currentTracks.has(track)) {
        this.localStream.addTrack(track);
        currentTracks.add(track);
      }
    }
  }

  _syncSlotTrackToLocalStream(previousTrack, nextTrack) {
    if (!this.localStream) return;
    const tracks = new Set(this.localStream.getTracks());
    const previousStillUsed = [...this._localTrackSlots.values()].some(
      (slot) => slot.track === previousTrack,
    );
    let changed = false;
    if (previousTrack && !previousStillUsed && tracks.has(previousTrack)) {
      this.localStream.removeTrack(previousTrack);
      changed = true;
    }
    if (nextTrack && !tracks.has(nextTrack)) {
      this.localStream.addTrack(nextTrack);
      changed = true;
    }
    if (changed) this._emit('localStream', { stream: this.localStream });
  }

  _closeAllPeers({ emitLeft = true, reason = 'dropped' } = {}) {
    const memberIds = new Set([
      ...this.pairs.keys(),
      ...this._controllers.keys(),
      ...this._memberStates.keys(),
      ...this._pairRecovery.keys(),
      ...this._joinedMembers.keys(),
      ...this.remoteStreams.keys(),
      ...this.dataChannels.keys(),
      ...this._memberTransports.keys(),
    ]);
    for (const memberId of memberIds) {
      this._closeMember(memberId, { emitLeft, reason });
    }
  }

  _teardownMemberSession(
    memberId,
    { pendingInitialOffer = undefined, recordFailedOffer = false } = {},
  ) {
    const token = this._nextMemberToken(memberId);
    const hadActiveSession =
      this.pairs.has(memberId) || this._controllers.has(memberId);
    this._pairCleanups.get(memberId)?.();
    this._pairCleanups.delete(memberId);
    const transport = this._memberTransports.get(memberId);
    if (transport) {
      if (recordFailedOffer && transport.appliedOfferSdp) {
        rememberBounded(transport.failedOfferSdps, transport.appliedOfferSdp);
      }
      transport.activeOfferCallback = null;
      transport.activeRestartCallback = null;
      transport.appliedOfferSdp = null;
      if (pendingInitialOffer !== undefined) {
        transport.pendingInitialOffer = pendingInitialOffer;
      } else if (hadActiveSession) {
        transport.pendingInitialOffer = null;
      }
    }
    this._controllers.get(memberId)?.abort();
    this._controllers.delete(memberId);
    this.pairs.get(memberId)?.dispose();
    this.pairs.delete(memberId);
    const closedChannel = this._closeDataChannel(memberId);
    const stream = this.remoteStreams.get(memberId) ?? null;
    this.remoteStreams.delete(memberId);
    this._remoteMemberStreamEntries.delete(memberId);
    if (closedChannel && this._state !== 'closed') {
      this._emit('dataChannelClose', {
        peerId: memberId,
        memberId,
        channel: closedChannel,
      });
    }
    if (stream) this._emitMemberStreamRemoved(memberId, stream);
    return { stream, token };
  }

  _closeMember(memberId, { emitLeft = true, reason = 'dropped' } = {}) {
    this._clearRecoveryTimer(memberId);
    this._pairRecovery.delete(memberId);
    this._memberStates.delete(memberId);
    this._joinedMembers.delete(memberId);
    const transport = this._memberTransports.get(memberId);
    this._memberTransports.delete(memberId);
    const { stream, token } = this._teardownMemberSession(memberId);
    if (this._memberTokens.get(memberId) === token) {
      this._memberTokens.delete(memberId);
    }
    this._closePairSignaling(memberId, transport?.pairSignaling);
    if (emitLeft) this._emitMemberLeft(memberId, stream, reason);
  }

  _closePairSignaling(memberId, pairSignaling) {
    if (typeof pairSignaling?.close !== 'function') return;
    try {
      const result = pairSignaling.close();
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch((error) => {
          log(`[Room] Pair signaling close failed for "${memberId}":`, error);
        });
      }
    } catch (error) {
      log(`[Room] Pair signaling close threw for "${memberId}":`, error);
    }
  }

  /**
   * The RTCPeerConnection for a member with an established pair, or null. It
   * may later be failed or closed; check connectionState. Senders for local
   * track slots are stable for the connection's lifetime: setLocalTrack uses
   * replaceTrack, which keeps sender parameters.
   */
  getPeerConnection(memberId) {
    return this.pairs.get(memberId)?.peerConnection ?? null;
  }

  /** Snapshot of connected members' RTCPeerConnections, keyed by memberId. */
  peerConnections() {
    const connections = new Map();
    for (const [memberId, pair] of this.pairs) {
      if (pair.peerConnection) connections.set(memberId, pair.peerConnection);
    }
    return connections;
  }

  /** Current connection state for a remote member in presence, or null. */
  getMemberState(memberId) {
    return this._memberStates.get(memberId) ?? null;
  }

  /** Snapshot of tracked remote members' connection states, keyed by memberId. */
  memberStates() {
    return new Map(this._memberStates);
  }

  /**
   * Tear down any existing session for a present remote member and immediately
   * rebuild a fresh session. Resets the automatic pair recovery budget for that
   * member.
   */
  reconnectMember(memberId) {
    if (this._state === 'closed') {
      return Promise.reject(
        new Error('P2PRoom.reconnectMember: room is closed'),
      );
    }
    if (this._state !== 'active') {
      return Promise.reject(
        new Error('P2PRoom.reconnectMember: room is not joined'),
      );
    }
    if (
      typeof memberId !== 'string' ||
      !memberId ||
      memberId === this.peerId
    ) {
      return Promise.reject(
        new Error(`P2PRoom.reconnectMember: invalid member "${memberId}"`),
      );
    }
    if (!this._isMemberPresent(memberId)) {
      return Promise.reject(
        new Error(
          `P2PRoom.reconnectMember: member "${memberId}" is not in the room`,
        ),
      );
    }

    const role = this.peerId < memberId ? 'initiator' : 'joiner';
    return this._startRebuildNow(memberId, {
      reason: 'manual',
      requestRebuild: role === 'joiner',
    });
  }

  send(memberId, data) {
    const pair = this.pairs.get(memberId);
    if (!pair) throw new Error(`P2PRoom.send: unknown member "${memberId}"`);
    pair.send(data);
  }

  broadcast(data) {
    let sent = 0;
    for (const pair of this.pairs.values()) {
      if (pair.dataChannel?.readyState !== 'open') continue;
      pair.send(data);
      sent += 1;
    }
    return sent;
  }

  _bindDataChannel(memberId, channel) {
    if (this._state !== 'active') return;
    if (this.dataChannels.get(memberId) === channel) return;

    this._closeDataChannel(memberId);
    this.dataChannels.set(memberId, channel);
    // A listener may replace this channel (e.g. via reconnectMember); handlers
    // of a replaced channel must not touch the new entry.
    const isCurrent = () => this.dataChannels.get(memberId) === channel;

    const onOpen = () =>
      this._emit('dataChannelOpen', { peerId: memberId, memberId, channel });
    const onMessage = (event) => {
      this._emit('dataChannelMessage', {
        peerId: memberId,
        memberId,
        channel,
        data: event.data,
      });
    };
    const onClose = () => {
      if (!isCurrent()) return;
      this._closeDataChannel(memberId);
      this._emit('dataChannelClose', { peerId: memberId, memberId, channel });
    };

    channel.addEventListener('open', onOpen);
    channel.addEventListener('message', onMessage);
    channel.addEventListener('close', onClose);

    this._dataChannelCleanups.set(memberId, () => {
      channel.removeEventListener('open', onOpen);
      channel.removeEventListener('message', onMessage);
      channel.removeEventListener('close', onClose);
    });

    this._emit('dataChannel', { peerId: memberId, memberId, channel });
    if (isCurrent() && channel.readyState === 'open') onOpen();
  }


  _closeDataChannel(memberId) {
    const channel = this.dataChannels.get(memberId) ?? null;
    this._dataChannelCleanups.get(memberId)?.();
    this._dataChannelCleanups.delete(memberId);
    this.dataChannels.delete(memberId);
    return channel;
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _setState(nextState) {
    const previous = this.state;
    this._state = nextState;
    const state = this.state;
    if (state === previous) return;
    this._emit('statechange', { state, previous });
  }

  /**
   * Resolve once the first onPeers snapshot has been received, or after a
   * short timeout for adapters that violate the snapshot contract (degrades
   * to the previous join-blind behavior instead of blocking forever).
   */
  _awaitPresenceSnapshot(timeoutMs = 2000) {
    if (this._presenceSeen) return Promise.resolve();
    return new Promise((resolve) => {
      const waiter = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this._presenceWaiters.delete(waiter);
        resolve();
      }, timeoutMs);
      this._presenceWaiters.add(waiter);
    });
  }

  _setMembers(memberPresence) {
    const nextPresence = memberPresence.map(clonePresenceMember);
    if (areSamePresenceMembers(this._memberPresence, nextPresence)) return;
    this._memberPresence = nextPresence;
    this._memberIds = nextPresence.map((member) => member.memberId);
    this._emitMembersChanged();
  }

  _emitMembersChanged() {
    this._emit('membersChanged', {
      members: this.members,
      memberPresence: this.memberPresence,
      memberCount: this.memberCount,
      memberCapacity: this.memberCapacity,
    });
  }

  _emitMemberJoined(memberId) {
    this._emit('memberJoined', { memberId });
    this._emit('peerJoined', { peerId: memberId, memberId });
  }

  _emitMemberLeft(memberId, stream, reason) {
    log(`[Room] Member "${memberId}" left (${reason})`);
    this._emit('memberLeft', { memberId, stream, reason });
    this._emit('peerLeft', { peerId: memberId, memberId, stream, reason });
  }

  _emitMemberStream(detail) {
    this._emit('memberStream', detail);
    this._emit('peerStream', { ...detail, peerId: detail.memberId });
  }

  _emitMemberStreamRemoved(memberId, stream) {
    this._emit('memberStreamRemoved', { memberId, stream });
    this._emit('peerStreamRemoved', { peerId: memberId, memberId, stream });
  }

  _emitAlone(reason) {
    this._emit('alone', {
      members: this.members,
      memberCount: this.memberCount,
      reason,
    });
  }

  _emitMemberTrack(detail) {
    this._emit('memberTrack', detail);
    this._emit('peerTrack', { ...detail, peerId: detail.memberId });
  }

  _emitFull(memberIds = this._memberIds) {
    this._emit('full', {
      members: [...memberIds],
      memberCount: memberIds.length,
      memberCapacity: this.memberCapacity,
      peerIds: [...memberIds],
      maxPeers: this.memberCapacity,
    });
  }

  _isFull(memberIds = this._memberIds) {
    if (!Number.isFinite(this.memberCapacity)) return false;
    // Members admit newcomers in presence order, so a local peer listed past
    // the limit is overflow that no one will connect to.
    const index = memberIds.indexOf(this.peerId);
    if (index !== -1) return index >= this.memberCapacity;
    return memberIds.length >= this.memberCapacity;
  }

  _allowedMemberIds(memberIds) {
    if (!Number.isFinite(this.memberCapacity)) return memberIds;
    const remoteMemberIds = memberIds.filter((id) => id !== this.peerId);
    const isAdmitted = (id) =>
      this.pairs.has(id) ||
      this._controllers.has(id) ||
      this._memberStates.has(id);
    // Admitted members keep their slots; overflow is refused without eviction.
    return [
      ...remoteMemberIds.filter(isAdmitted),
      ...remoteMemberIds.filter((id) => !isAdmitted(id)),
    ].slice(0, Math.max(0, this.memberCapacity - 1));
  }

  _trackListener(type, callback, handler) {
    if (!this._listenerMap.has(type)) {
      this._listenerMap.set(type, new Map());
    }
    const callbacks = this._listenerMap.get(type);
    if (!callbacks.has(callback)) {
      callbacks.set(callback, new Set());
    }
    callbacks.get(callback).add(handler);
  }

  _forgetListener(type, callback, handler) {
    const handlers = this._listenerMap.get(type)?.get(callback);
    handlers?.delete(handler);
    if (handlers?.size === 0) {
      this._listenerMap.get(type)?.delete(callback);
    }
  }
}

export class RoomFullError extends Error {
  constructor(message = 'P2PRoom.join: room is full') {
    super(message);
    this.name = 'RoomFullError';
  }
}

export class LocalStreamError extends Error {
  constructor(message = 'P2PRoom.join: local stream failed', options = {}) {
    super(message, { cause: options.cause });
    this.name = 'LocalStreamError';
    if (options.cause !== undefined && this.cause === undefined) {
      this.cause = options.cause;
    }
  }
}

export class LocalTrackReplacementError extends AggregateError {
  constructor(slotId, failures) {
    super(
      failures.map(({ error }) => error),
      `P2PRoom.setLocalTrack: failed for slot "${slotId}" on member(s): ${failures
        .map(({ memberId }) => memberId)
        .join(', ')}`,
    );
    this.name = 'LocalTrackReplacementError';
    this.slotId = slotId;
    this.failures = failures;
  }
}

export function isRoomFullError(error) {
  return error instanceof RoomFullError;
}

export function isLocalStreamError(error) {
  return error instanceof LocalStreamError;
}

function createRoomFullError() {
  return new RoomFullError();
}

function createLocalStreamError(cause) {
  return new LocalStreamError(undefined, { cause });
}

function createAbortError() {
  return createPeerAbortError('P2PRoom: aborted');
}

function stopStream(stream) {
  stream?.getTracks?.().forEach((track) => track.stop());
}

function areSamePresenceMembers(a, b) {
  if (a.length !== b.length) return false;
  return a.every((member, index) => {
    const next = b[index];
    if (member.memberId !== next.memberId) return false;
    return presenceDataKey(member.data) === presenceDataKey(next.data);
  });
}

function toPublicState(state) {
  return state === 'active' ? 'joined' : state;
}

function normalizePresenceSnapshot(snapshot) {
  const peers = Array.isArray(snapshot?.members) ? snapshot.members : [];
  const explicitlyLeft = new Set(
    Array.isArray(snapshot?.departed)
      ? snapshot.departed
          .filter(
            (departure) =>
              departure?.reason === 'left' &&
              typeof departure.memberId === 'string',
          )
          .map((departure) => departure.memberId)
      : [],
  );
  const byMemberId = new Map();
  const duplicates = new Set();

  for (const entry of peers) {
    const member = normalizePresenceEntry(entry);
    if (!member) continue;
    if (byMemberId.has(member.memberId)) duplicates.add(member.memberId);
    byMemberId.set(member.memberId, member);
  }

  if (duplicates.size > 0) {
    log(
      `[Room] Duplicate memberId(s) in presence snapshot ignored: ${[
        ...duplicates,
      ].join(', ')}`,
    );
  }

  return { members: [...byMemberId.values()], explicitlyLeft };
}

function normalizePresenceEntry(entry) {
  if (typeof entry === 'string') return { memberId: entry };
  if (!entry || typeof entry !== 'object') return null;
  const memberId = typeof entry.memberId === 'string' ? entry.memberId : null;
  if (!memberId) return null;
  if (entry.data === undefined) return { memberId };
  if (!isPresenceData(entry.data)) return { memberId };
  return { memberId, data: entry.data };
}

function clonePresenceMember(member) {
  return member.data === undefined
    ? { memberId: member.memberId }
    : { memberId: member.memberId, data: structuredClone(member.data) };
}

function assertPresenceData(data, methodName) {
  if (isPresenceData(data)) return;
  throw new TypeError(`${methodName}: presence data must be an object`);
}

function isPresenceData(data) {
  return data != null && typeof data === 'object' && !Array.isArray(data);
}

function presenceDataKey(data) {
  if (data === undefined) return undefined;
  try {
    return JSON.stringify(data);
  } catch (_) {
    return data;
  }
}

function normalizePairRecoveryOptions(value) {
  if (value === false) return null;
  if (value === undefined || value === true) return PAIR_RECOVERY_DEFAULTS;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(
      'P2PRoom: pairRecovery must be a boolean or an options object',
    );
  }
  const options = { ...PAIR_RECOVERY_DEFAULTS, ...value };
  for (const name of [
    'maxAttempts',
    'initialBackoffMs',
    'backoffFactor',
    'maxBackoffMs',
  ]) {
    if (typeof options[name] !== 'number' || !Number.isFinite(options[name])) {
      throw new TypeError(`P2PRoom: pairRecovery.${name} must be a finite number`);
    }
  }
  if (!Number.isInteger(options.maxAttempts) || options.maxAttempts <= 0) {
    throw new TypeError(
      'P2PRoom: pairRecovery.maxAttempts must be a positive integer',
    );
  }
  for (const name of ['initialBackoffMs', 'maxBackoffMs']) {
    if (options[name] < 0) {
      throw new TypeError(`P2PRoom: pairRecovery.${name} must be non-negative`);
    }
  }
  if (options.backoffFactor < 1) {
    throw new TypeError('P2PRoom: pairRecovery.backoffFactor must be at least 1');
  }
  return Object.freeze(options);
}

function extractSdpOriginSessionId(sdp) {
  if (typeof sdp !== 'string') return null;
  const match = sdp.match(/^o=\S+\s+(\S+)/m);
  return match ? match[1] : null;
}

function extractSdpFingerprints(sdp) {
  if (typeof sdp !== 'string') return null;
  const matches = [...sdp.matchAll(/^a=fingerprint:([^\r\n]+)/gm)].map(
    (match) => match[1].trim(),
  );
  return matches.length > 0 ? [...new Set(matches)].sort().join('|') : null;
}

function getSdpIdentity(sdp) {
  const fp = extractSdpFingerprints(sdp);
  const origin = extractSdpOriginSessionId(sdp);
  if (!fp && !origin) return null;
  return `${fp ?? ''}|${origin ?? ''}`;
}

function isDifferentRemotePeerConnection(currentSdp, nextSdp) {
  const currentFp = extractSdpFingerprints(currentSdp);
  const nextFp = extractSdpFingerprints(nextSdp);
  if (currentFp && nextFp && currentFp !== nextFp) return true;

  const currentOrigin = extractSdpOriginSessionId(currentSdp);
  const nextOrigin = extractSdpOriginSessionId(nextSdp);
  if (currentOrigin && nextOrigin && currentOrigin !== nextOrigin) return true;

  return false;
}

function rememberBounded(set, value, maxSize = 32) {
  set.add(value);
  if (set.size > maxSize) {
    set.delete(set.values().next().value);
  }
}

function createRequestId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
