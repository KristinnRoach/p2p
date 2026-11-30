import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const sessionMocks = vi.hoisted(() => ({
  startP2PSession: vi.fn(),
  joinP2PSession: vi.fn(),
}));

vi.mock('../src/session.js', () => sessionMocks);

import {
  LocalStreamError,
  LocalTrackReplacementError,
  P2PRoom,
  RoomFullError,
  isLocalStreamError,
  isRoomFullError,
  joinP2PRoom,
  watchP2PRoom,
} from '../src/room.js';
import { setLogger } from '../src/logger.js';
import { P2P_ERROR_CODES } from '../src/peer.js';

function createPairSignaling() {
  return {
    sendOffer: vi.fn(),
    sendAnswer: vi.fn(),
    onOffer: vi.fn(),
    onAnswer: vi.fn(),
    sendCandidate: vi.fn(),
    onRemoteCandidate: vi.fn(),
  };
}

function createTestRoomSignaling(overrides = {}) {
  let onPeers = null;

  return {
    join: vi.fn(),
    leave: vi.fn(),
    cleanupSignaling: vi.fn(),
    onPeers: vi.fn((callback) => {
      onPeers = callback;
      return () => {
        onPeers = null;
      };
    }),
    createPeerSignaling: vi.fn(() => createPairSignaling()),
    emitPeers(membersOrSnapshot) {
      onPeers?.(
        Array.isArray(membersOrSnapshot)
          ? {
              members: membersOrSnapshot.map((entry) =>
                typeof entry === 'string' ? { memberId: entry } : entry,
              ),
            }
          : membersOrSnapshot,
      );
    },
    ...overrides,
  };
}

async function flushAsyncWork() {
  await Promise.resolve();
  await Promise.resolve();
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createResolvedSession() {
  const listeners = new Map();
  return {
    state: 'connected',
    dispose: vi.fn(),
    dataChannel: null,
    setLocalTrack: vi.fn(),
    on: vi.fn((type, callback) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(callback);
      return () => listeners.get(type)?.delete(callback);
    }),
    emit(type, detail) {
      for (const callback of listeners.get(type) ?? []) callback(detail);
    },
  };
}

function createVideoTrack() {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  return canvas.captureStream().getVideoTracks()[0];
}

function createFakeStream() {
  const track = { stop: vi.fn() };
  return {
    getTracks: vi.fn(() => [track]),
    track,
  };
}

describe('P2PRoom', () => {
  beforeEach(() => {
    sessionMocks.startP2PSession.mockReset();
    sessionMocks.joinP2PSession.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    setLogger(() => {});
  });

  it('passes ICE recovery to pairs and scopes forwarded events', async () => {
    const session = createResolvedSession();
    sessionMocks.startP2PSession.mockResolvedValue(session);
    const signaling = createTestRoomSignaling();
    const callback = vi.fn();
    const room = await joinP2PRoom({
      signaling,
      peerId: 'a',
      iceRecovery: { maxAttempts: 2 },
      onIceReconnecting: callback,
    });

    signaling.emitPeers(['b']);
    await flushAsyncWork();
    session.emit('iceReconnecting', {
      attempt: 1,
      maxAttempts: 2,
      reason: 'failed',
      nextDelayMs: 0,
    });

    expect(sessionMocks.startP2PSession).toHaveBeenCalledWith(
      expect.objectContaining({
        iceRecovery: { maxAttempts: 2 },
      }),
    );
    expect(callback).toHaveBeenCalledWith(
      {
        attempt: 1,
        maxAttempts: 2,
        reason: 'failed',
        nextDelayMs: 0,
        memberId: 'b',
        peerId: 'b',
      },
      expect.any(CustomEvent),
    );

    await room.dispose();
  });

  it('passes the connection timeout to pairs', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const room = await joinP2PRoom({
      signaling,
      peerId: 'a',
      connectedTimeoutMs: 12000,
    });

    signaling.emitPeers(['b']);
    await flushAsyncWork();

    expect(sessionMocks.startP2PSession).toHaveBeenCalledWith(
      expect.objectContaining({ connectedTimeoutMs: 12000 }),
    );

    await room.dispose();
  });

  it('shares one ICE server lifecycle across room pairs and keeps it on leave', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const provider = vi.fn(async () => ({
      iceServers: [{ urls: 'stun:test.example' }],
    }));
    const room = await joinP2PRoom({
      signaling,
      peerId: 'a',
      iceServersProvider: provider,
    });

    signaling.emitPeers(['b', 'c']);
    await flushAsyncWork();

    const firstManager =
      sessionMocks.startP2PSession.mock.calls[0][0]._iceServersManager;
    expect(
      sessionMocks.startP2PSession.mock.calls[1][0]._iceServersManager,
    ).toBe(firstManager);

    await room.leave();
    expect(room._iceServersManager).toBe(firstManager);
    await expect(firstManager.ensureFresh('initial')).resolves.toBeUndefined();
    await room.dispose();
    await expect(firstManager.ensureFresh('initial')).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('replaces a reserved slot across every active pair and local stream', async () => {
    const sessions = [createResolvedSession(), createResolvedSession()];
    sessionMocks.startP2PSession
      .mockResolvedValueOnce(sessions[0])
      .mockResolvedValueOnce(sessions[1]);
    const signaling = createTestRoomSignaling();
    const stream = new MediaStream();
    const first = createVideoTrack();
    const second = createVideoTrack();
    const localStreamEvents = [];
    const room = await joinP2PRoom({
      signaling,
      peerId: 'a',
      localStream: stream,
      localTrackSlots: [{ id: 'primary-video', kind: 'video', track: null }],
      onLocalStream: ({ stream: nextStream }) =>
        localStreamEvents.push(nextStream),
    });

    try {
      signaling.emitPeers(['b', 'c']);
      await flushAsyncWork();

      await room.setLocalTrack('primary-video', first);
      expect(sessions[0].setLocalTrack).toHaveBeenCalledWith(
        'primary-video',
        first,
      );
      expect(sessions[1].setLocalTrack).toHaveBeenCalledWith(
        'primary-video',
        first,
      );
      expect(stream.getTracks()).toEqual([first]);

      await room.setLocalTrack('primary-video', second);
      expect(stream.getTracks()).toEqual([second]);
      await room.setLocalTrack('primary-video', null);
      expect(stream.getTracks()).toEqual([]);
      await room.setLocalTrack('primary-video', first);
      expect(stream.getTracks()).toEqual([first]);
      expect(localStreamEvents).toEqual([stream, stream, stream, stream]);

      // Replacing a slot with its current track leaves the stream unchanged
      // and must not emit another localStream event.
      await room.setLocalTrack('primary-video', first);
      expect(stream.getTracks()).toEqual([first]);
      expect(localStreamEvents).toHaveLength(4);
      expect(first.readyState).toBe('live');
      expect(second.readyState).toBe('live');
    } finally {
      await room.dispose();
      first.stop();
      second.stop();
    }
  });

  it('retains changed slots for members joining later', async () => {
    const session = createResolvedSession();
    sessionMocks.startP2PSession.mockResolvedValue(session);
    const signaling = createTestRoomSignaling();
    const track = createVideoTrack();
    const room = await joinP2PRoom({
      signaling,
      peerId: 'a',
      localTrackSlots: [{ id: 'primary-video', kind: 'video', track: null }],
    });

    try {
      await room.setLocalTrack('primary-video', track);
      signaling.emitPeers(['b']);
      await flushAsyncWork();

      expect(sessionMocks.startP2PSession).toHaveBeenCalledWith(
        expect.objectContaining({
          localTrackSlots: [{ id: 'primary-video', kind: 'video', track }],
        }),
      );
    } finally {
      await room.dispose();
      track.stop();
    }
  });

  it('repeats slot catch-up when replacement changes during pair registration', async () => {
    const sessionDeferred = createDeferred();
    const catchupDeferred = createDeferred();
    const session = createResolvedSession();
    session.setLocalTrack
      .mockImplementationOnce(() => catchupDeferred.promise)
      .mockResolvedValue(undefined);
    sessionMocks.startP2PSession.mockReturnValue(sessionDeferred.promise);
    const signaling = createTestRoomSignaling();
    const first = createVideoTrack();
    const second = createVideoTrack();
    const room = await joinP2PRoom({
      signaling,
      peerId: 'a',
      localTrackSlots: [{ id: 'primary-video', kind: 'video', track: null }],
    });

    try {
      signaling.emitPeers(['b']);
      await room.setLocalTrack('primary-video', first);
      sessionDeferred.resolve(session);
      await flushAsyncWork();

      expect(session.setLocalTrack).toHaveBeenCalledWith(
        'primary-video',
        first,
      );
      expect(room.pairs.has('b')).toBe(false);

      await room.setLocalTrack('primary-video', second);
      catchupDeferred.resolve();
      await flushAsyncWork();
      await flushAsyncWork();

      expect(session.setLocalTrack).toHaveBeenLastCalledWith(
        'primary-video',
        second,
      );
      expect(session.setLocalTrack).toHaveBeenCalledTimes(2);
      expect(room.pairs.get('b')).toBe(session);
    } finally {
      await room.dispose();
      first.stop();
      second.stop();
    }
  });

  it('rejects unknown slots and kind mismatches clearly', async () => {
    const signaling = createTestRoomSignaling();
    const video = createVideoTrack();
    const room = await joinP2PRoom({
      signaling,
      peerId: 'a',
      localTrackSlots: [{ id: 'microphone', kind: 'audio', track: null }],
    });

    try {
      await expect(room.setLocalTrack('missing', null)).rejects.toThrow(
        'unknown slot "missing"',
      );
      await expect(room.setLocalTrack('microphone', video)).rejects.toThrow(
        'must be audio, got video',
      );
    } finally {
      await room.dispose();
      video.stop();
    }
  });

  it('rejects slot replacement after the room is closed', async () => {
    const signaling = createTestRoomSignaling();
    const stream = new MediaStream();
    const track = createVideoTrack();
    const room = await joinP2PRoom({
      signaling,
      peerId: 'a',
      localStream: stream,
      localTrackSlots: [{ id: 'primary-video', kind: 'video', track: null }],
    });

    await room.dispose();
    await expect(room.setLocalTrack('primary-video', track)).rejects.toThrow(
      'P2PRoom.setLocalTrack: room is closed',
    );
    expect(stream.getTracks()).toEqual([]);
    track.stop();
  });

  it('reports per-member replacement failures while retaining desired state', async () => {
    const success = createResolvedSession();
    const failure = createResolvedSession();
    const cause = new Error('outside negotiated envelope');
    failure.setLocalTrack.mockRejectedValue(cause);
    sessionMocks.startP2PSession
      .mockResolvedValueOnce(success)
      .mockResolvedValueOnce(failure);
    const signaling = createTestRoomSignaling();
    const track = createVideoTrack();
    const room = await joinP2PRoom({
      signaling,
      peerId: 'a',
      localTrackSlots: [{ id: 'primary-video', kind: 'video', track: null }],
    });

    try {
      signaling.emitPeers(['b', 'c']);
      await flushAsyncWork();

      let replacementError;
      try {
        await room.setLocalTrack('primary-video', track);
      } catch (error) {
        replacementError = error;
      }

      expect(replacementError).toBeInstanceOf(LocalTrackReplacementError);
      expect(replacementError.slotId).toBe('primary-video');
      expect(replacementError.failures).toEqual([
        { memberId: 'c', error: cause },
      ]);
      expect(room.localStream.getTracks()).toEqual([track]);

      const late = createResolvedSession();
      sessionMocks.startP2PSession.mockResolvedValueOnce(late);
      signaling.emitPeers(['b', 'c', 'd']);
      await flushAsyncWork();
      expect(sessionMocks.startP2PSession).toHaveBeenLastCalledWith(
        expect.objectContaining({
          localTrackSlots: [{ id: 'primary-video', kind: 'video', track }],
        }),
      );
    } finally {
      await room.dispose();
      track.stop();
    }
  });

  it('does not transfer factory-stream ownership to replacement tracks', async () => {
    const signaling = createTestRoomSignaling();
    const ownedTrack = createVideoTrack();
    const replacement = createVideoTrack();
    const ownedStream = new MediaStream([ownedTrack]);
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      getLocalStream: () => ownedStream,
      localTrackSlots: [
        { id: 'primary-video', kind: 'video', track: ownedTrack },
      ],
    });

    try {
      await room.join();
      await room.setLocalTrack('primary-video', replacement);
      await room.leave();

      expect(ownedTrack.readyState).toBe('ended');
      expect(replacement.readyState).toBe('live');
    } finally {
      await room.dispose();
      replacement.stop();
    }
  });

  it('stops tracks added later to a legacy factory-owned stream', async () => {
    const signaling = createTestRoomSignaling();
    const initialTrack = createVideoTrack();
    const laterTrack = createVideoTrack();
    const ownedStream = new MediaStream([initialTrack]);
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      getLocalStream: () => ownedStream,
    });

    await room.join();
    ownedStream.addTrack(laterTrack);
    await room.leave();

    expect(initialTrack.readyState).toBe('ended');
    expect(laterTrack.readyState).toBe('ended');
    await room.dispose();
  });

  it('watches peers without joining presence or connecting to peers', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();

    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
    });

    signaling.emitPeers(['b']);
    await flushAsyncWork();

    expect(signaling.onPeers).toHaveBeenCalledOnce();
    expect(signaling.join).not.toHaveBeenCalled();
    expect(signaling.createPeerSignaling).not.toHaveBeenCalled();
    expect(sessionMocks.startP2PSession).not.toHaveBeenCalled();

    await room.dispose();
    await room.dispose();

    expect(signaling.leave).not.toHaveBeenCalled();
    expect(signaling.cleanupSignaling).toHaveBeenCalledOnce();
  });

  it('joins from watch mode and connects to existing peers', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const stateChanges = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onStateChange: (detail) => stateChanges.push(detail),
    });

    expect(room.state).toBe('watching');
    signaling.emitPeers(['b']);
    await room.join();
    await flushAsyncWork();

    expect(room.state).toBe('joined');
    expect(stateChanges).toEqual([
      { previous: 'watching', state: 'joining' },
      { previous: 'joining', state: 'joined' },
    ]);
    expect(signaling.join).toHaveBeenCalledWith('a');
    expect(signaling.createPeerSignaling).toHaveBeenCalledWith({
      localPeerId: 'a',
      remotePeerId: 'b',
    });
    expect(sessionMocks.startP2PSession).toHaveBeenCalledOnce();

    await room.leave();

    expect(room.state).toBe('watching');
    expect(stateChanges).toEqual([
      { previous: 'watching', state: 'joining' },
      { previous: 'joining', state: 'joined' },
      { previous: 'joined', state: 'leaving' },
      { previous: 'leaving', state: 'watching' },
    ]);

    await room.dispose();

    expect(room.state).toBe('closed');
    expect(stateChanges).toEqual([
      { previous: 'watching', state: 'joining' },
      { previous: 'joining', state: 'joined' },
      { previous: 'joined', state: 'leaving' },
      { previous: 'leaving', state: 'watching' },
      { previous: 'watching', state: 'closed' },
    ]);
  });

  it('wraps getLocalStream failures with LocalStreamError', async () => {
    const signaling = createTestRoomSignaling();
    const cause = new DOMException('Permission denied', 'NotAllowedError');
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      getLocalStream: () => {
        throw cause;
      },
    });

    try {
      await room.join();
      throw new Error('Expected join to reject');
    } catch (error) {
      expect(error).toBeInstanceOf(LocalStreamError);
      expect(isLocalStreamError(error)).toBe(true);
      expect(error.cause).toBe(cause);
    }

    expect(signaling.join).not.toHaveBeenCalled();
    expect(room.state).toBe('watching');

    await room.dispose();
  });

  it('exposes room members and emits membersChanged', async () => {
    const signaling = createTestRoomSignaling();
    const membersChanged = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      memberCapacity: 3,
      onMembersChanged: (detail) => membersChanged.push(detail),
    });

    signaling.emitPeers(['a', 'b']);
    await flushAsyncWork();

    expect(room.members).toEqual(['a', 'b']);
    expect(room.memberCount).toBe(2);
    expect(room.memberCapacity).toBe(3);
    expect(room.isFull).toBe(false);
    expect(membersChanged).toEqual([
      {
        members: ['a', 'b'],
        memberPresence: [{ memberId: 'a' }, { memberId: 'b' }],
        memberCount: 2,
        memberCapacity: 3,
      },
    ]);

    signaling.emitPeers(['a', 'b', 'c']);
    await flushAsyncWork();

    expect(room.members).toEqual(['a', 'b', 'c']);
    expect(room.memberCount).toBe(3);
    expect(membersChanged).toEqual([
      {
        members: ['a', 'b'],
        memberPresence: [{ memberId: 'a' }, { memberId: 'b' }],
        memberCount: 2,
        memberCapacity: 3,
      },
      {
        members: ['a', 'b', 'c'],
        memberPresence: [
          { memberId: 'a' },
          { memberId: 'b' },
          { memberId: 'c' },
        ],
        memberCount: 3,
        memberCapacity: 3,
      },
    ]);

    await room.dispose();
  });

  it('exposes structured member presence data without changing members', async () => {
    const signaling = createTestRoomSignaling();
    const membersChanged = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onMembersChanged: (detail) => membersChanged.push(detail),
    });

    signaling.emitPeers([
      { memberId: 'a', data: { displayName: 'Ada', muted: false } },
      { memberId: 'b', data: { displayName: 'Ben', ringing: true } },
    ]);
    await flushAsyncWork();

    expect(room.members).toEqual(['a', 'b']);
    expect(room.memberPresence).toEqual([
      { memberId: 'a', data: { displayName: 'Ada', muted: false } },
      { memberId: 'b', data: { displayName: 'Ben', ringing: true } },
    ]);
    expect(membersChanged.at(-1)).toEqual({
      members: ['a', 'b'],
      memberPresence: [
        { memberId: 'a', data: { displayName: 'Ada', muted: false } },
        { memberId: 'b', data: { displayName: 'Ben', ringing: true } },
      ],
      memberCount: 2,
      memberCapacity: Infinity,
    });

    const snapshot = room.memberPresence;
    snapshot[0].data.muted = true;
    snapshot.pop();
    expect(room.memberPresence).toEqual([
      { memberId: 'a', data: { displayName: 'Ada', muted: false } },
      { memberId: 'b', data: { displayName: 'Ben', ringing: true } },
    ]);

    await room.dispose();
  });

  it('de-dupes duplicate presence snapshots by memberId', async () => {
    const signaling = createTestRoomSignaling();
    const logs = [];
    setLogger((...args) => logs.push(args));
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
    });

    signaling.emitPeers([
      { memberId: 'a', data: { displayName: 'Ada' } },
      { memberId: 'b', data: { displayName: 'Ben', muted: false } },
      { memberId: 'b', data: { displayName: 'Ben', muted: true } },
      'c',
      'c',
    ]);
    await flushAsyncWork();

    expect(room.members).toEqual(['a', 'b', 'c']);
    expect(room.memberPresence).toEqual([
      { memberId: 'a', data: { displayName: 'Ada' } },
      { memberId: 'b', data: { displayName: 'Ben', muted: true } },
      { memberId: 'c' },
    ]);
    expect(room.memberCount).toBe(3);
    expect(logs).toEqual([
      ['[Room] Duplicate memberId(s) in presence snapshot ignored: b, c'],
    ]);

    await room.dispose();
  });

  it('rebuilds the connection when the same peerId leaves and rejoins', async () => {
    const sessions = [];
    sessionMocks.startP2PSession.mockImplementation(() => {
      const session = createResolvedSession();
      sessions.push(session);
      return Promise.resolve(session);
    });
    const signaling = createTestRoomSignaling();
    const room = await watchP2PRoom({ signaling, peerId: 'a' });

    signaling.emitPeers(['b']);
    await room.join();
    await flushAsyncWork();
    expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(1);
    expect(room.pairs.has('b')).toBe(true);

    // 'b' drops out of presence (reload, disconnect, or TTL expiry).
    signaling.emitPeers([]);
    await flushAsyncWork();
    expect(sessions[0].dispose).toHaveBeenCalledOnce();
    expect(room.pairs.has('b')).toBe(false);

    // The same peerId returns: a fresh session is built, not the stale one.
    signaling.emitPeers(['b']);
    await flushAsyncWork();
    expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(2);
    expect(room.pairs.has('b')).toBe(true);

    await room.dispose();
  });

  it('emits membersChanged on a data-only change with unchanged membership', async () => {
    const signaling = createTestRoomSignaling();
    const membersChanged = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onMembersChanged: (detail) => membersChanged.push(detail),
    });

    signaling.emitPeers([
      { memberId: 'a', data: { muted: false } },
      { memberId: 'b' },
    ]);
    await flushAsyncWork();
    expect(membersChanged).toHaveLength(1);

    // Same members, only 'a' presence data changes (e.g. mute toggle).
    signaling.emitPeers([
      { memberId: 'a', data: { muted: true } },
      { memberId: 'b' },
    ]);
    await flushAsyncWork();

    expect(room.members).toEqual(['a', 'b']);
    expect(membersChanged).toHaveLength(2);
    expect(membersChanged.at(-1).memberPresence).toEqual([
      { memberId: 'a', data: { muted: true } },
      { memberId: 'b' },
    ]);

    // An identical snapshot does not re-fire.
    signaling.emitPeers([
      { memberId: 'a', data: { muted: true } },
      { memberId: 'b' },
    ]);
    await flushAsyncWork();
    expect(membersChanged).toHaveLength(2);

    await room.dispose();
  });

  it('passes initial and updated presence data to signaling', async () => {
    const signaling = createTestRoomSignaling({
      updatePresenceData: vi.fn(),
    });
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      presenceData: { displayName: 'Ada', callState: 'ringing' },
    });

    await room.join();
    await room.setPresenceData({ displayName: 'Ada', callState: 'joined' });

    expect(signaling.join).toHaveBeenCalledWith('a', {
      displayName: 'Ada',
      callState: 'ringing',
    });
    expect(signaling.updatePresenceData).toHaveBeenCalledWith('a', {
      displayName: 'Ada',
      callState: 'joined',
    });

    await room.dispose();
  });

  it('exposes remote member streams in room member order', async () => {
    const firstStream = createFakeStream();
    const secondStream = createFakeStream();
    const streams = [firstStream, secondStream];
    sessionMocks.startP2PSession.mockImplementation(({ onRemoteStream }) => {
      onRemoteStream({ stream: streams.shift() });
      return Promise.resolve(createResolvedSession());
    });
    const signaling = createTestRoomSignaling();
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
    });

    signaling.emitPeers(['c', 'b']);
    await room.join();
    await flushAsyncWork();

    expect(room.remoteMemberStreams).toEqual([
      { memberId: 'c', stream: firstStream },
      { memberId: 'b', stream: secondStream },
    ]);

    await room.dispose();
  });

  it('defensively de-dupes remote member streams by memberId', async () => {
    const stream = createFakeStream();
    const signaling = createTestRoomSignaling();
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
    });

    room._memberIds = ['b', 'b'];
    room.remoteStreams.set('b', stream);

    expect(room.remoteMemberStreams).toEqual([{ memberId: 'b', stream }]);

    await room.dispose();
  });

  it('keeps remote member stream entries stable when member order changes', async () => {
    const firstStream = createFakeStream();
    const secondStream = createFakeStream();
    const streams = [firstStream, secondStream];
    sessionMocks.startP2PSession.mockImplementation(({ onRemoteStream }) => {
      onRemoteStream({ stream: streams.shift() });
      return Promise.resolve(createResolvedSession());
    });
    const signaling = createTestRoomSignaling();
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
    });

    signaling.emitPeers(['b', 'c']);
    await room.join();
    await flushAsyncWork();

    const previousStreams = room.remoteMemberStreams;
    signaling.emitPeers(['c', 'b']);
    await flushAsyncWork();

    expect(room.remoteMemberStreams).toEqual([
      previousStreams[1],
      previousStreams[0],
    ]);
    expect(room.remoteMemberStreams[0]).toBe(previousStreams[1]);
    expect(room.remoteMemberStreams[1]).toBe(previousStreams[0]);

    await room.dispose();
  });

  it('emits memberStreamRemoved (and peerStreamRemoved) when a member with a stream leaves', async () => {
    const stream = createFakeStream();
    sessionMocks.startP2PSession.mockImplementation(({ onRemoteStream }) => {
      onRemoteStream({ stream });
      return Promise.resolve(createResolvedSession());
    });
    const signaling = createTestRoomSignaling();
    const removed = [];
    const peerRemoved = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onMemberStreamRemoved: (detail) => removed.push(detail),
    });
    room.on('peerStreamRemoved', (detail) => peerRemoved.push(detail));

    signaling.emitPeers(['b']);
    await room.join();
    await flushAsyncWork();

    signaling.emitPeers([]);
    await flushAsyncWork();

    expect(removed).toEqual([{ memberId: 'b', stream }]);
    expect(peerRemoved).toEqual([{ peerId: 'b', memberId: 'b', stream }]);

    await room.dispose();
  });

  it('does not emit memberStreamRemoved for a member that never had a stream', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const removed = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onMemberStreamRemoved: (detail) => removed.push(detail),
    });

    signaling.emitPeers(['b']);
    await room.join();
    await flushAsyncWork();

    signaling.emitPeers([]);
    await flushAsyncWork();

    expect(removed).toEqual([]);

    await room.dispose();
  });

  it('exposes member peer connections and clears them when a member leaves', async () => {
    const pc = new RTCPeerConnection();
    const session = { ...createResolvedSession(), peerConnection: pc };
    sessionMocks.startP2PSession.mockResolvedValue(session);
    const signaling = createTestRoomSignaling();
    const onPeerConnection = vi.fn();
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onPeerConnection,
    });

    try {
      signaling.emitPeers(['a', 'b']);
      await room.join();
      await flushAsyncWork();

      expect(onPeerConnection).toHaveBeenCalledTimes(1);
      expect(onPeerConnection.mock.calls[0][0]).toEqual({
        memberId: 'b',
        peerConnection: pc,
      });
      expect(room.getPeerConnection('b')).toBe(pc);
      expect(room.peerConnections()).toEqual(new Map([['b', pc]]));

      signaling.emitPeers(['a']);
      await flushAsyncWork();

      expect(room.getPeerConnection('b')).toBeNull();
      expect(room.peerConnections().size).toBe(0);
    } finally {
      await room.dispose();
      pc.close();
    }
  });

  it('disposes a pair whose member leaves during slot catch-up', async () => {
    const pendingReplacement = createDeferred();
    const session = {
      ...createResolvedSession(),
      peerConnection: {},
      setLocalTrack: vi.fn(() => pendingReplacement.promise),
    };
    const sessionStarted = createDeferred();
    sessionMocks.startP2PSession.mockReturnValue(sessionStarted.promise);
    const signaling = createTestRoomSignaling();
    const onPeerConnection = vi.fn();
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      localTrackSlots: [{ id: 'camera', kind: 'video', track: null }],
      onPeerConnection,
    });
    const track = createVideoTrack();

    try {
      signaling.emitPeers(['a', 'b']);
      await room.join();
      // Change the slot before the session resolves so catch-up must run.
      await room.setLocalTrack('camera', track);
      sessionStarted.resolve(session);
      await flushAsyncWork();
      expect(session.setLocalTrack).toHaveBeenCalled();

      signaling.emitPeers(['a']);
      pendingReplacement.resolve();
      await flushAsyncWork();
      await flushAsyncWork();

      expect(onPeerConnection).not.toHaveBeenCalled();
      expect(room.pairs.has('b')).toBe(false);
      expect(session.dispose).toHaveBeenCalled();
    } finally {
      await room.dispose();
      track.stop();
    }
  });

  it('emits alone when the last remote member leaves', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const alone = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onAlone: (detail) => alone.push(detail),
    });

    signaling.emitPeers(['b']);
    await room.join();
    await flushAsyncWork();
    expect(alone).toEqual([]);

    signaling.emitPeers([]);
    await flushAsyncWork();

    expect(alone).toEqual([
      { members: [], memberCount: 0, reason: 'dropped' },
    ]);

    await room.dispose();
  });

  it('reports explicit and dropped member departures', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const memberLeft = [];
    const peerLeft = [];
    const logs = [];
    setLogger((...args) => logs.push(args));
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onMemberLeft: (detail) => memberLeft.push(detail),
      onPeerLeft: (detail) => peerLeft.push(detail),
    });

    signaling.emitPeers(['b', 'c']);
    await room.join();
    await flushAsyncWork();

    signaling.emitPeers({
      members: [],
      departed: [{ memberId: 'b', reason: 'left' }],
    });
    await flushAsyncWork();

    expect(memberLeft).toEqual([
      { memberId: 'b', stream: null, reason: 'left' },
      { memberId: 'c', stream: null, reason: 'dropped' },
    ]);
    expect(peerLeft).toEqual([
      { peerId: 'b', memberId: 'b', stream: null, reason: 'left' },
      { peerId: 'c', memberId: 'c', stream: null, reason: 'dropped' },
    ]);
    expect(logs).toEqual([
      ['[Room] Member "b" left (left)'],
      ['[Room] Member "c" left (dropped)'],
    ]);

    await room.dispose();
  });

  it('reports alone as dropped when any departure is not explicit', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const alone = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onAlone: (detail) => alone.push(detail),
    });

    signaling.emitPeers(['b', 'c']);
    await room.join();
    await flushAsyncWork();

    signaling.emitPeers({
      members: [],
      departed: [{ memberId: 'b', reason: 'left' }],
    });
    await flushAsyncWork();

    expect(alone).toEqual([
      { members: [], memberCount: 0, reason: 'dropped' },
    ]);

    await room.dispose();
  });

  it('reports alone as left when every departure is explicit', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const alone = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onAlone: (detail) => alone.push(detail),
    });

    signaling.emitPeers(['b', 'c']);
    await room.join();
    await flushAsyncWork();

    signaling.emitPeers({
      members: [],
      departed: [
        { memberId: 'b', reason: 'left' },
        { memberId: 'c', reason: 'left' },
      ],
    });
    await flushAsyncWork();

    expect(alone).toEqual([
      { members: [], memberCount: 0, reason: 'left' },
    ]);

    await room.dispose();
  });

  it('does not emit alone when joining an empty room', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const alone = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onAlone: (detail) => alone.push(detail),
    });

    signaling.emitPeers([]);
    await room.join();
    await flushAsyncWork();

    expect(alone).toEqual([]);

    await room.dispose();
  });

  it('auto-disposes the room when the last remote member leaves with autoDisposeWhenAlone', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      autoDisposeWhenAlone: true,
    });

    signaling.emitPeers(['b']);
    await room.join();
    await flushAsyncWork();
    expect(room.state).toBe('joined');

    signaling.emitPeers([]);
    await flushAsyncWork();

    expect(room.state).toBe('closed');
    expect(signaling.leave).toHaveBeenCalledWith('a');
  });

  it('refreshes provider-owned presence while joined', async () => {
    vi.useFakeTimers();
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const refreshPresence = vi.fn();
    const signaling = createTestRoomSignaling({ refreshPresence });
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
    });

    await room.join();
    await vi.advanceTimersByTimeAsync(5000);

    expect(refreshPresence).toHaveBeenCalledWith('a');

    await room.leave();
    await vi.advanceTimersByTimeAsync(5000);

    expect(refreshPresence).toHaveBeenCalledTimes(1);

    await room.dispose();
  });

  it('emits synchronous presence refresh failures through the room error event', async () => {
    vi.useFakeTimers();
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const refreshError = new Error('refresh failed');
    const signaling = createTestRoomSignaling({
      refreshPresence: vi.fn(() => {
        throw refreshError;
      }),
    });
    const errors = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onError: (detail) => errors.push(detail),
    });

    await room.join();
    await vi.advanceTimersByTimeAsync(5000);

    expect(errors).toEqual([{ peerId: 'a', error: refreshError }]);

    await room.dispose();
  });

  it('does not treat pagehide as an explicit leave', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
    });

    await room.join();
    window.dispatchEvent(new Event('pagehide'));
    await flushAsyncWork();

    expect(signaling.leave).not.toHaveBeenCalled();

    await room.dispose();
  });

  it('supports signaling and media factories with room-owned media cleanup', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const stream = createFakeStream();
    const localStreams = [];
    const createSignaling = vi.fn(() => signaling);
    const getLocalStream = vi.fn(() => stream);

    const room = await watchP2PRoom({
      roomId: 'room-a',
      createSignaling,
      getLocalStream,
      peerId: 'a',
      onLocalStream: ({ stream }) => localStreams.push(stream),
    });

    expect(createSignaling).toHaveBeenCalledOnce();
    expect(createSignaling).toHaveBeenCalledWith({ roomId: 'room-a' });
    expect(getLocalStream).not.toHaveBeenCalled();

    signaling.emitPeers(['b']);
    await room.join();
    await flushAsyncWork();

    expect(getLocalStream).toHaveBeenCalledOnce();
    expect(localStreams).toEqual([stream]);
    expect(sessionMocks.startP2PSession).toHaveBeenCalledWith(
      expect.objectContaining({ localStream: stream }),
    );

    await room.leave();

    expect(stream.track.stop).toHaveBeenCalledOnce();

    await room.join();

    expect(getLocalStream).toHaveBeenCalledTimes(2);

    await room.dispose();
  });

  it('waits for factory signaling when joining before ready resolves', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const createSignaling = vi.fn(() => Promise.resolve(signaling));

    const room = new P2PRoom({
      roomId: 'room-a',
      createSignaling,
      peerId: 'a',
      autoJoin: false,
    });

    await room.join();

    expect(createSignaling).toHaveBeenCalledOnce();
    expect(signaling.join).toHaveBeenCalledWith('a');

    await room.dispose();
  });

  it('waits for an in-flight join before closing signaling', async () => {
    const signaling = createTestRoomSignaling();
    const join = createDeferred();
    signaling.join.mockReturnValue(join.promise);
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
    });

    const joinPromise = room.join();
    await flushAsyncWork();
    const disposePromise = room.dispose();

    expect(signaling.cleanupSignaling).not.toHaveBeenCalled();

    join.resolve();

    await expect(joinPromise).rejects.toMatchObject({ name: 'AbortError' });
    await disposePromise;

    expect(signaling.leave).toHaveBeenCalledWith('a');
    expect(signaling.cleanupSignaling).toHaveBeenCalledOnce();
  });

  it('suppresses async signaling cleanup failures when closed during factory setup', async () => {
    const signaling = createTestRoomSignaling({
      cleanupSignaling: vi.fn(() => Promise.reject(new Error('cleanup failed'))),
    });
    const deferred = createDeferred();
    const room = new P2PRoom({
      roomId: 'room-a',
      createSignaling: () => deferred.promise,
      peerId: 'a',
      autoJoin: false,
    });

    await room.dispose();
    deferred.resolve(signaling);

    await expect(room.ready).rejects.toMatchObject({ name: 'AbortError' });
    await flushAsyncWork();

    expect(signaling.cleanupSignaling).toHaveBeenCalledOnce();
  });

  it('retries factory signaling after a failed lazy join', async () => {
    const signaling = createTestRoomSignaling();
    const createSignaling = vi
      .fn()
      .mockRejectedValueOnce(new Error('signaling failed'))
      .mockResolvedValueOnce(signaling);
    const room = new P2PRoom({
      roomId: 'room-a',
      createSignaling,
      peerId: 'a',
      autoJoin: false,
    });

    await expect(room.ready).rejects.toThrow('signaling failed');
    await room.join();

    expect(createSignaling).toHaveBeenCalledTimes(2);
    expect(signaling.join).toHaveBeenCalledWith('a');

    await room.dispose();
  });

  it('does not request factory media when the room is full while watching', async () => {
    const signaling = createTestRoomSignaling();
    const getLocalStream = vi.fn(() => createFakeStream());
    const room = await watchP2PRoom({
      roomId: 'room-a',
      createSignaling: () => signaling,
      getLocalStream,
      peerId: 'c',
      memberCapacity: 2,
    });

    signaling.emitPeers(['a', 'b']);

    await expect(room.join()).rejects.toBeInstanceOf(RoomFullError);
    try {
      await room.join();
    } catch (error) {
      expect(isRoomFullError(error)).toBe(true);
    }

    expect(getLocalStream).not.toHaveBeenCalled();

    await room.dispose();
  });

  it('stops factory-created media when room join fails', async () => {
    const signaling = createTestRoomSignaling();
    const stream = createFakeStream();
    signaling.join.mockRejectedValue(new Error('join failed'));

    const room = await watchP2PRoom({
      roomId: 'room-a',
      createSignaling: () => signaling,
      getLocalStream: () => stream,
      peerId: 'a',
    });

    await expect(room.join()).rejects.toThrow('join failed');

    expect(stream.track.stop).toHaveBeenCalledOnce();

    await room.dispose();
  });

  it('rejects ambiguous room resource inputs', () => {
    const signaling = createTestRoomSignaling();

    expect(
      () =>
        new P2PRoom({
          signaling,
          createSignaling: () => signaling,
          roomId: 'room-a',
          peerId: 'a',
        }),
    ).toThrow('pass either signaling or createSignaling');

    expect(
      () =>
        new P2PRoom({
          signaling,
          localStream: createFakeStream(),
          getLocalStream: () => createFakeStream(),
          peerId: 'a',
        }),
    ).toThrow('pass either localStream or getLocalStream');
  });

  it('requires roomId when using a signaling factory', () => {
    expect(
      () =>
        new P2PRoom({
          createSignaling: () => createTestRoomSignaling(),
          peerId: 'a',
        }),
    ).toThrow('roomId is required with createSignaling');
  });

  it('leaves active presence without closing the room subscription', async () => {
    const session = createResolvedSession();
    sessionMocks.startP2PSession.mockResolvedValue(session);
    const signaling = createTestRoomSignaling();
    const memberLeft = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      onMemberLeft: (detail) => memberLeft.push(detail),
    });

    signaling.emitPeers(['b']);
    await room.join();
    await flushAsyncWork();

    signaling.leave.mockImplementationOnce(() => {
      expect(session.dispose).not.toHaveBeenCalled();
    });
    await room.leave();
    signaling.emitPeers(['c']);
    await flushAsyncWork();

    expect(signaling.leave).toHaveBeenCalledWith('a');
    expect(session.dispose).toHaveBeenCalled();
    expect(memberLeft).toEqual([
      { memberId: 'b', stream: null, reason: 'left' },
    ]);
    expect(signaling.cleanupSignaling).not.toHaveBeenCalled();
    expect(sessionMocks.startP2PSession).toHaveBeenCalledOnce();

    await room.join();
    await flushAsyncWork();

    expect(signaling.join).toHaveBeenCalledTimes(2);
    expect(signaling.createPeerSignaling).toHaveBeenCalledTimes(2);

    await room.dispose();
  });

  it('disposes once and closes signaling after departure settles', async () => {
    const session = createResolvedSession();
    sessionMocks.startP2PSession.mockResolvedValue(session);
    const signaling = createTestRoomSignaling();
    const leave = createDeferred();
    signaling.leave.mockReturnValue(leave.promise);
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
    });

    signaling.emitPeers(['b']);
    await room.join();
    await flushAsyncWork();

    const firstDispose = room.dispose();
    const secondDispose = room.dispose();
    await Promise.resolve();

    expect(secondDispose).toBe(firstDispose);
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(signaling.leave).toHaveBeenCalledWith('a');
    expect(signaling.cleanupSignaling).not.toHaveBeenCalled();

    leave.resolve();
    await firstDispose;

    expect(signaling.cleanupSignaling).toHaveBeenCalledOnce();
  });

  it('still closes signaling when departure fails during disposal', async () => {
    const signaling = createTestRoomSignaling();
    const leaveError = new Error('leave failed');
    signaling.leave.mockRejectedValue(leaveError);
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
    });

    await room.join();

    await expect(room.dispose()).rejects.toBe(leaveError);

    expect(signaling.cleanupSignaling).toHaveBeenCalledOnce();
    expect(room.state).toBe('closed');
  });

  it('rolls back local leave state when signaling leave rejects', async () => {
    const session = createResolvedSession();
    sessionMocks.startP2PSession.mockResolvedValue(session);
    const signaling = createTestRoomSignaling();
    const leaveError = new Error('leave failed');
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
    });

    signaling.emitPeers(['b']);
    await room.join();
    await flushAsyncWork();
    signaling.leave.mockRejectedValueOnce(leaveError);

    await expect(room.leave()).rejects.toThrow('leave failed');

    expect(room._state).toBe('watching');
    expect(room._joinStarted).toBe(false);
    expect(room._joined).toBe(false);
    expect(session.dispose).toHaveBeenCalled();

    await room.dispose();
    expect(signaling.leave).toHaveBeenCalledTimes(2);
  });

  it('does not retry signaling leave on dispose after a successful leave', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const room = await watchP2PRoom({ signaling, peerId: 'a' });

    signaling.emitPeers(['b']);
    await room.join();
    await room.leave();
    await room.dispose();

    expect(signaling.leave).toHaveBeenCalledOnce();
  });

  describe('memberCapacity once joined', () => {
    async function joinWithCapacity(peerId, memberCapacity) {
      sessionMocks.startP2PSession.mockImplementation(async () =>
        createResolvedSession(),
      );
      sessionMocks.joinP2PSession.mockImplementation(async () =>
        createResolvedSession(),
      );
      const signaling = createTestRoomSignaling();
      const room = await watchP2PRoom({ signaling, peerId, memberCapacity });
      signaling.emitPeers([]);
      await room.join();
      const connectedTo = () =>
        signaling.createPeerSignaling.mock.calls.map(
          ([{ remotePeerId }]) => remotePeerId,
        );
      return { room, signaling, connectedTo };
    }

    it('refuses overflow members when presence includes the local peer', async () => {
      const { room, signaling, connectedTo } = await joinWithCapacity('a', 2);

      signaling.emitPeers(['a', 'b', 'c']);
      await flushAsyncWork();

      expect(connectedTo()).toEqual(['b']);

      await room.dispose();
    });

    it('keeps an admitted member when a newcomer sorts ahead of it', async () => {
      const { room, signaling, connectedTo } = await joinWithCapacity('b', 2);
      const left = vi.fn();
      room.on('memberLeft', left);

      signaling.emitPeers(['b', 'c']);
      await flushAsyncWork();
      signaling.emitPeers(['a', 'b', 'c']);
      await flushAsyncWork();

      expect(connectedTo()).toEqual(['c']);
      expect(left).not.toHaveBeenCalled();

      await room.dispose();
    });

    it('admits a refused member once a slot frees up', async () => {
      const { room, signaling, connectedTo } = await joinWithCapacity('b', 2);

      signaling.emitPeers(['b', 'c']);
      await flushAsyncWork();
      signaling.emitPeers(['a', 'b', 'c']);
      await flushAsyncWork();
      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      expect(connectedTo()).toEqual(['c', 'a']);

      await room.dispose();
    });
  });

  it('emits full while watching and rejects join when memberCapacity is reached', async () => {
    const signaling = createTestRoomSignaling();
    const full = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'c',
      memberCapacity: 2,
      onFull: (detail) => full.push(detail),
    });

    signaling.emitPeers(['a', 'b']);
    await flushAsyncWork();

    expect(full).toEqual([
      {
        members: ['a', 'b'],
        memberCount: 2,
        memberCapacity: 2,
        peerIds: ['a', 'b'],
        maxPeers: 2,
      },
    ]);

    await expect(room.join()).rejects.toBeInstanceOf(RoomFullError);

    expect(full).toEqual([
      {
        members: ['a', 'b'],
        memberCount: 2,
        memberCapacity: 2,
        peerIds: ['a', 'b'],
        maxPeers: 2,
      },
      {
        members: ['a', 'b'],
        memberCount: 2,
        memberCapacity: 2,
        peerIds: ['a', 'b'],
        maxPeers: 2,
      },
    ]);
    expect(signaling.join).not.toHaveBeenCalled();
    expect(signaling.createPeerSignaling).not.toHaveBeenCalled();

    await room.dispose();
  });

  it('waits for the first presence snapshot before joining when capacity is finite', async () => {
    const signaling = createTestRoomSignaling();
    const room = await watchP2PRoom({
      signaling,
      peerId: 'c',
      memberCapacity: 2,
    });

    // Join before any presence has been delivered (e.g. a backend that only
    // pushes peers asynchronously). The room must not join blind.
    const joinPromise = room.join();
    signaling.emitPeers(['a', 'b']);

    await expect(joinPromise).rejects.toBeInstanceOf(RoomFullError);
    expect(signaling.join).not.toHaveBeenCalled();
    expect(signaling.createPeerSignaling).not.toHaveBeenCalled();

    await room.dispose();
  });

  it('allows joining when memberCapacity is reached but local member is present', async () => {
    sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
    const signaling = createTestRoomSignaling();
    const full = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      memberCapacity: 2,
      onFull: (detail) => full.push(detail),
    });

    signaling.emitPeers(['a', 'b']);
    await room.join();
    await flushAsyncWork();

    expect(full).toHaveLength(0);
    expect(signaling.join).toHaveBeenCalledWith('a');
    expect(sessionMocks.startP2PSession).toHaveBeenCalledOnce();

    await room.dispose();
  });

  it('leaves and rejects join when the room fills during join', async () => {
    const join = createDeferred();
    const signaling = createTestRoomSignaling();
    signaling.join.mockReturnValue(join.promise);
    const full = [];
    const room = await watchP2PRoom({
      signaling,
      peerId: 'c',
      memberCapacity: 2,
      onFull: (detail) => full.push(detail),
    });

    signaling.emitPeers(['a']);
    const joinPromise = room.join();
    signaling.emitPeers(['a', 'b']);
    await flushAsyncWork();

    expect(full).toEqual([
      {
        members: ['a', 'b'],
        memberCount: 2,
        memberCapacity: 2,
        peerIds: ['a', 'b'],
        maxPeers: 2,
      },
    ]);

    join.resolve();

    await expect(joinPromise).rejects.toBeInstanceOf(RoomFullError);
    expect(signaling.leave).toHaveBeenCalledWith('c');
    expect(signaling.createPeerSignaling).not.toHaveBeenCalled();
    expect(full).toEqual([
      {
        members: ['a', 'b'],
        memberCount: 2,
        memberCapacity: 2,
        peerIds: ['a', 'b'],
        maxPeers: 2,
      },
      {
        members: ['a', 'b'],
        memberCount: 2,
        memberCapacity: 2,
        peerIds: ['a', 'b'],
        maxPeers: 2,
      },
    ]);

    await room.dispose();
  });

  it('leaves and rejects join when presence lists the local peer past capacity', async () => {
    const join = createDeferred();
    const signaling = createTestRoomSignaling();
    signaling.join.mockReturnValue(join.promise);
    const room = await watchP2PRoom({
      signaling,
      peerId: 'c',
      memberCapacity: 2,
    });

    // b and c both passed the pre-join check against ['a'].
    signaling.emitPeers(['a']);
    const joinPromise = room.join();
    await flushAsyncWork();
    signaling.emitPeers(['a', 'b', 'c']);
    join.resolve();

    await expect(joinPromise).rejects.toBeInstanceOf(RoomFullError);
    expect(signaling.leave).toHaveBeenCalledWith('c');
    expect(signaling.createPeerSignaling).not.toHaveBeenCalled();
    expect(room._state).toBe('watching');

    await room.dispose();
  });

  it('stays closed when disposed during overflow cleanup', async () => {
    const join = createDeferred();
    const leave = createDeferred();
    const signaling = createTestRoomSignaling();
    signaling.join.mockReturnValue(join.promise);
    signaling.leave.mockReturnValue(leave.promise);
    const room = await watchP2PRoom({
      signaling,
      peerId: 'c',
      memberCapacity: 2,
    });

    signaling.emitPeers(['a']);
    const joinPromise = room.join();
    joinPromise.catch(() => {});
    await flushAsyncWork();
    signaling.emitPeers(['a', 'b', 'c']);
    join.resolve();
    await flushAsyncWork();

    const disposed = room.dispose();
    leave.resolve();
    await disposed;
    await joinPromise.catch(() => {});

    expect(room._state).toBe('closed');
  });

  it('joins when presence lists the local peer within capacity', async () => {
    sessionMocks.joinP2PSession.mockResolvedValue(createResolvedSession());
    const join = createDeferred();
    const signaling = createTestRoomSignaling();
    signaling.join.mockReturnValue(join.promise);
    const room = await watchP2PRoom({
      signaling,
      peerId: 'b',
      memberCapacity: 2,
    });

    signaling.emitPeers(['a']);
    const joinPromise = room.join();
    await flushAsyncWork();
    signaling.emitPeers(['a', 'b', 'c']);
    join.resolve();

    await joinPromise;
    expect(room._state).toBe('active');

    await room.dispose();
  });

  it('still rejects with room full when cleanup leave fails during join', async () => {
    const join = createDeferred();
    const signaling = createTestRoomSignaling();
    const stream = createFakeStream();
    signaling.join.mockReturnValue(join.promise);
    signaling.leave.mockRejectedValue(new Error('leave failed'));
    const room = await watchP2PRoom({
      signaling,
      getLocalStream: () => stream,
      peerId: 'c',
      memberCapacity: 2,
    });

    signaling.emitPeers(['a']);
    const joinPromise = room.join();
    signaling.emitPeers(['a', 'b']);
    await flushAsyncWork();

    join.resolve();

    await expect(joinPromise).rejects.toBeInstanceOf(RoomFullError);
    expect(signaling.leave).toHaveBeenCalledWith('c');
    expect(stream.track.stop).toHaveBeenCalledOnce();
    expect(room._state).toBe('watching');
    expect(room._joinStarted).toBe(false);
    expect(room._joined).toBe(false);
    expect(room._leavePending).toBe(true);

    signaling.leave.mockResolvedValue();
    await room.dispose();
    expect(signaling.leave).toHaveBeenCalledTimes(2);
  });

  it('reports startup failures without emitting peerLeft', async () => {
    const startupError = new Error('startup failed');
    sessionMocks.startP2PSession.mockRejectedValue(startupError);
    const signaling = createTestRoomSignaling();
    const errors = [];
    const peerLeft = [];

    const room = new P2PRoom({
      signaling,
      peerId: 'a',
      onPeerLeft: (detail) => peerLeft.push(detail),
    });
    room.on('error', (detail) => errors.push(detail));

    await room.ready;
    signaling.emitPeers(['a', 'b']);
    await flushAsyncWork();

    expect(sessionMocks.startP2PSession).toHaveBeenCalledOnce();
    expect(errors).toEqual([
      { peerId: 'b', memberId: 'b', error: startupError },
    ]);
    expect(peerLeft).toHaveLength(0);

    await room.dispose();
  });

  it('propagates startup error codes through the error event', async () => {
    const actualSession = await vi.importActual('../src/session.js');
    sessionMocks.startP2PSession.mockImplementation(
      actualSession.startP2PSession,
    );
    const signaling = createTestRoomSignaling();
    const errors = [];

    const room = new P2PRoom({
      signaling,
      peerId: 'a',
      startTimeoutMs: 0,
      connectedTimeoutMs: 1,
    });
    room.on('error', (detail) => errors.push(detail));

    await room.ready;
    signaling.emitPeers(['a', 'b']);
    await vi.waitFor(() => expect(errors).toHaveLength(1));

    expect(errors[0]).toMatchObject({
      memberId: 'b',
      error: {
        code: P2P_ERROR_CODES.CONNECTION_TIMEOUT,
        message: expect.stringMatching(/connection timed out/),
      },
    });

    await room.dispose();
  });

  it('rejects joinP2PRoom when the signal aborts during room join', async () => {
    const join = createDeferred();
    const signaling = createTestRoomSignaling();
    signaling.join.mockReturnValue(join.promise);
    const controller = new AbortController();

    const roomPromise = joinP2PRoom({
      signaling,
      peerId: 'a',
      signal: controller.signal,
    });
    await flushAsyncWork();

    controller.abort();

    await expect(roomPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(signaling.leave).not.toHaveBeenCalled();

    join.resolve();
    await flushAsyncWork();

    expect(signaling.leave).toHaveBeenCalledWith('a');
  });

  it('rolls back room presence when the signal aborts after room join', async () => {
    const signaling = createTestRoomSignaling();
    const controller = new AbortController();
    signaling.join.mockImplementation(() => {
      controller.abort();
    });
    signaling.leave.mockRejectedValue(new Error('leave failed'));
    const room = await watchP2PRoom({
      signaling,
      peerId: 'a',
      signal: controller.signal,
    });

    await expect(room.join()).rejects.toMatchObject({ name: 'AbortError' });

    expect(signaling.join).toHaveBeenCalledWith('a');
    expect(signaling.leave).toHaveBeenCalledWith('a');
    expect(room._joinStarted).toBe(false);
    expect(room._joined).toBe(false);
    expect(room._state).toBe('closed');

    // dispose() retries the failed leave and surfaces the second failure.
    await expect(room.dispose()).rejects.toThrow('leave failed');
    expect(signaling.leave).toHaveBeenCalledTimes(2);
  });

  it('cleans up owned media when aborted after local stream resolves', async () => {
    const signaling = createTestRoomSignaling();
    const stream = createFakeStream();
    const controller = new AbortController();
    const room = await watchP2PRoom({
      signaling,
      getLocalStream: () => stream,
      peerId: 'a',
      signal: controller.signal,
      onLocalStream: () => controller.abort(),
    });

    await expect(room.join()).rejects.toMatchObject({ name: 'AbortError' });

    expect(stream.track.stop).toHaveBeenCalledOnce();
    expect(room._state).toBe('closed');
    expect(room._joinStarted).toBe(false);
    expect(signaling.join).not.toHaveBeenCalled();

    await room.dispose();
  });

  describe('pair recovery and member state', () => {
    it('retries failed initial pair connections with bounded backoff while the member stays present', async () => {
      vi.useFakeTimers();
      const firstError = new Error('initial failure');
      const recoveredSession = createResolvedSession();
      sessionMocks.startP2PSession
        .mockRejectedValueOnce(firstError)
        .mockResolvedValueOnce(recoveredSession);

      const signaling = createTestRoomSignaling();
      const joined = [];
      const left = [];
      const states = [];
      const reconnecting = [];
      const reconnected = [];

      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        pairRecovery: {
          maxAttempts: 3,
          initialBackoffMs: 100,
          backoffFactor: 2,
          maxBackoffMs: 1000,
        },
        onMemberJoined: (detail) => joined.push(detail.memberId),
        onMemberLeft: (detail) => left.push(detail.memberId),
        onMemberStateChange: (detail) => states.push(detail),
        onPairReconnecting: (detail) => reconnecting.push(detail),
        onPairReconnected: (detail) => reconnected.push(detail),
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(1);
      expect(room.pairs.has('b')).toBe(false);
      expect(room.getMemberState('b')).toBe('reconnecting');
      expect(reconnecting).toEqual([
        {
          memberId: 'b',
          peerId: 'b',
          attempt: 1,
          maxAttempts: 3,
          reason: 'start-failed',
          nextDelayMs: 100,
        },
      ]);

      // Routine presence metadata updates must not interrupt recovery backoff.
      signaling.emitPeers([
        { memberId: 'a' },
        { memberId: 'b', data: { muted: true } },
      ]);
      await flushAsyncWork();
      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(100);
      await flushAsyncWork();

      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(2);
      expect(room.pairs.get('b')).toBe(recoveredSession);
      expect(room.getMemberState('b')).toBe('connected');
      expect(room.memberStates().get('b')).toBe('connected');
      expect(joined).toEqual(['b']);
      expect(left).toEqual([]);
      expect(reconnected).toEqual([
        expect.objectContaining({
          memberId: 'b',
          peerId: 'b',
          attempt: 1,
          reason: 'start-failed',
        }),
      ]);
      expect(states.map((entry) => entry.state)).toEqual([
        'connecting',
        'reconnecting',
        'connected',
      ]);

      await room.dispose();
    });

    it('exhausts bounded pair recovery and leaves the member in failed state without a stuck pair', async () => {
      vi.useFakeTimers();
      const failure = new Error('unreachable');
      sessionMocks.startP2PSession.mockRejectedValue(failure);

      const signaling = createTestRoomSignaling();
      const reconnecting = [];
      const failed = [];
      const left = [];

      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        pairRecovery: {
          maxAttempts: 2,
          initialBackoffMs: 50,
          backoffFactor: 2,
          maxBackoffMs: 500,
        },
        onPairReconnecting: (detail) => reconnecting.push(detail),
        onPairReconnectFailed: (detail) => failed.push(detail),
        onMemberLeft: (detail) => left.push(detail),
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();
      expect(reconnecting).toHaveLength(1);
      expect(reconnecting[0].nextDelayMs).toBe(50);

      await vi.advanceTimersByTimeAsync(50);
      await flushAsyncWork();
      expect(reconnecting).toHaveLength(2);
      expect(reconnecting[1].nextDelayMs).toBe(100);

      await vi.advanceTimersByTimeAsync(100);
      await flushAsyncWork();

      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(3);
      expect(room.pairs.has('b')).toBe(false);
      expect(room.getMemberState('b')).toBe('failed');
      expect(failed).toEqual([
        {
          memberId: 'b',
          peerId: 'b',
          attempts: 2,
          reason: 'start-failed',
          error: failure,
        },
      ]);
      expect(left).toHaveLength(0);

      // Presence updates keep the member in failed state instead of retrying automatically.
      signaling.emitPeers([
        { memberId: 'a' },
        { memberId: 'b', data: { muted: true } },
      ]);
      await flushAsyncWork();
      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(3);

      // Leaving presence cleans up the failed member and emits memberLeft.
      signaling.emitPeers(['a']);
      await flushAsyncWork();
      expect(room.getMemberState('b')).toBeNull();
      expect(left).toHaveLength(1);
      expect(left[0].memberId).toBe('b');

      await room.dispose();
    });

    it('falls back from exhausted ICE recovery to a clean session rebuild', async () => {
      vi.useFakeTimers();
      const initialSession = createResolvedSession();
      const rebuiltSession = createResolvedSession();
      sessionMocks.startP2PSession
        .mockResolvedValueOnce(initialSession)
        .mockResolvedValueOnce(rebuiltSession);

      const signaling = createTestRoomSignaling();
      const iceFailed = [];
      const pairReconnecting = [];
      const pairReconnected = [];

      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        iceRecovery: { maxAttempts: 2 },
        pairRecovery: { maxAttempts: 2, initialBackoffMs: 50 },
        onIceReconnectFailed: (detail) => iceFailed.push(detail),
        onPairReconnecting: (detail) => pairReconnecting.push(detail),
        onPairReconnected: (detail) => pairReconnected.push(detail),
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();
      expect(room.pairs.get('b')).toBe(initialSession);
      expect(room.getMemberState('b')).toBe('connected');

      const iceError = new Error('ICE failed');
      initialSession.emit('iceReconnectFailed', {
        attempts: 2,
        reason: 'failed',
        error: iceError,
      });

      expect(iceFailed).toHaveLength(1);
      expect(initialSession.dispose).toHaveBeenCalledOnce();
      expect(room.pairs.has('b')).toBe(false);
      expect(room.getMemberState('b')).toBe('reconnecting');
      expect(pairReconnecting).toEqual([
        {
          memberId: 'b',
          peerId: 'b',
          attempt: 1,
          maxAttempts: 2,
          reason: 'ice-reconnect-failed',
          nextDelayMs: 50,
        },
      ]);

      await vi.advanceTimersByTimeAsync(50);
      await flushAsyncWork();

      expect(room.pairs.get('b')).toBe(rebuiltSession);
      expect(room.getMemberState('b')).toBe('connected');
      expect(pairReconnected).toEqual([
        expect.objectContaining({
          memberId: 'b',
          attempt: 1,
          reason: 'ice-reconnect-failed',
        }),
      ]);

      await room.dispose();
    });

    it('tears down a failed pair without automatic retries when pairRecovery is false', async () => {
      const initialSession = createResolvedSession();
      sessionMocks.startP2PSession.mockResolvedValueOnce(initialSession);
      const signaling = createTestRoomSignaling();

      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        pairRecovery: false,
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();
      expect(room.pairs.get('b')).toBe(initialSession);

      initialSession.emit('disconnected', {
        reason: 'failed',
        iceRecoveryScheduled: false,
      });

      expect(initialSession.dispose).toHaveBeenCalledOnce();
      expect(room.pairs.has('b')).toBe(false);
      expect(room.getMemberState('b')).toBe('failed');
      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(1);

      await room.dispose();
    });

    it('supports manual reconnectMember and sends a rebuild request from the joiner', async () => {
      const initialSession = createResolvedSession();
      const rebuiltSession = createResolvedSession();
      sessionMocks.joinP2PSession
        .mockResolvedValueOnce(initialSession)
        .mockResolvedValueOnce(rebuiltSession);

      const sendIceRestartRequest = vi.fn();
      const signaling = createTestRoomSignaling({
        createPeerSignaling: vi.fn(() => ({
          ...createPairSignaling(),
          sendIceRestartRequest,
          onIceRestartRequest: vi.fn(),
        })),
      });

      const room = await joinP2PRoom({
        signaling,
        peerId: 'b',
        pairRecovery: false,
      });

      await expect(room.reconnectMember('a')).rejects.toThrow(
        /is not in the room/,
      );

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();
      expect(room.pairs.get('a')).toBe(initialSession);
      expect(sendIceRestartRequest).not.toHaveBeenCalled();

      // Simulate pair failure leaving member in failed state.
      initialSession.emit('disconnected', {
        reason: 'failed',
        iceRecoveryScheduled: false,
      });
      expect(room.getMemberState('a')).toBe('failed');

      await room.reconnectMember('a');
      await flushAsyncWork();

      expect(room.pairs.get('a')).toBe(rebuiltSession);
      expect(room.getMemberState('a')).toBe('connected');
      expect(sendIceRestartRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: expect.any(String),
          rebuild: true,
        }),
      );

      await expect(room.reconnectMember('b')).rejects.toThrow(/invalid member/);

      await room.dispose();
      await expect(room.reconnectMember('a')).rejects.toThrow(/room is closed/);
    });

    it('rebuilds the initiator pair once per deduplicated remote rebuild request', async () => {
      const initialSession = createResolvedSession();
      const rebuiltSession = createResolvedSession();
      sessionMocks.startP2PSession
        .mockResolvedValueOnce(initialSession)
        .mockResolvedValueOnce(rebuiltSession);

      let restartHandler = null;
      const signaling = createTestRoomSignaling({
        createPeerSignaling: vi.fn(() => ({
          ...createPairSignaling(),
          sendIceRestartRequest: vi.fn(),
          onIceRestartRequest: vi.fn((callback) => {
            restartHandler = callback;
            return () => {
              if (restartHandler === callback) restartHandler = null;
            };
          }),
        })),
      });

      const room = await joinP2PRoom({ signaling, peerId: 'a' });
      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();
      expect(room.pairs.get('b')).toBe(initialSession);

      restartHandler?.({ requestId: 'req-1', rebuild: true });
      await flushAsyncWork();

      expect(initialSession.dispose).toHaveBeenCalledOnce();
      expect(room.pairs.get('b')).toBe(rebuiltSession);
      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(2);

      // Replaying the same requestId is ignored.
      restartHandler?.({ requestId: 'req-1', rebuild: true });
      await flushAsyncWork();
      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(2);

      await room.dispose();
    });

    it('rebuilds the joiner session when an incoming offer comes from a new remote peer connection', async () => {
      const initialSession = createResolvedSession();
      const rebuiltSession = createResolvedSession();
      const receivedOffers = [];
      let rawOnOffer = null;

      sessionMocks.joinP2PSession
        .mockImplementationOnce(async ({ signaling }) => {
          signaling.onOffer((offer) => receivedOffers.push(['first', offer]));
          return initialSession;
        })
        .mockImplementationOnce(async ({ signaling }) => {
          signaling.onOffer((offer) => receivedOffers.push(['second', offer]));
          return rebuiltSession;
        });

      const signaling = createTestRoomSignaling({
        createPeerSignaling: vi.fn(() => ({
          ...createPairSignaling(),
          onOffer: vi.fn((callback) => {
            rawOnOffer = callback;
            return () => {
              if (rawOnOffer === callback) rawOnOffer = null;
            };
          }),
        })),
      });

      const room = await joinP2PRoom({ signaling, peerId: 'b' });
      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      const offer1 = {
        type: 'offer',
        sdp: 'v=0\r\no=- 111111 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:AA\r\n',
      };
      const iceRestartOffer = {
        type: 'offer',
        sdp: 'v=0\r\no=- 111111 3 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:AA\r\n',
      };
      const rebuiltOffer = {
        type: 'offer',
        sdp: 'v=0\r\no=- 222222 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 BB:BB\r\n',
      };

      rawOnOffer(offer1);
      rawOnOffer(iceRestartOffer);
      expect(sessionMocks.joinP2PSession).toHaveBeenCalledTimes(1);
      expect(receivedOffers).toEqual([
        ['first', offer1],
        ['first', iceRestartOffer],
      ]);

      rawOnOffer(rebuiltOffer);
      await flushAsyncWork();

      expect(initialSession.dispose).toHaveBeenCalledOnce();
      expect(sessionMocks.joinP2PSession).toHaveBeenCalledTimes(2);
      expect(room.pairs.get('a')).toBe(rebuiltSession);
      expect(receivedOffers).toEqual([
        ['first', offer1],
        ['first', iceRestartOffer],
        ['second', rebuiltOffer],
      ]);

      await room.dispose();
    });

    it('forwards post-startup non-fatal session errors without tearing down the pair', async () => {
      const session = createResolvedSession();
      sessionMocks.startP2PSession.mockResolvedValue(session);
      const signaling = createTestRoomSignaling();
      const errors = [];

      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        onError: (detail) => errors.push(detail),
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      const dcError = Object.assign(new Error('dc timeout'), {
        code: P2P_ERROR_CODES.DATA_CHANNEL_OPEN_TIMEOUT,
      });
      session.emit('error', { error: dcError, phase: 'datachannel' });

      expect(errors).toEqual([
        {
          peerId: 'b',
          memberId: 'b',
          error: dcError,
          phase: 'datachannel',
        },
      ]);
      expect(room.pairs.get('b')).toBe(session);
      expect(session.dispose).not.toHaveBeenCalled();

      await room.dispose();
    });

    it('preserves admitted member capacity slots while a member is recovering', async () => {
      vi.useFakeTimers();
      const failedStartup = new Error('transient');
      const recoveredSession = createResolvedSession();
      sessionMocks.startP2PSession
        .mockRejectedValueOnce(failedStartup)
        .mockResolvedValueOnce(recoveredSession);

      const signaling = createTestRoomSignaling();
      const room = await watchP2PRoom({
        signaling,
        peerId: 'a',
        memberCapacity: 2,
        pairRecovery: { maxAttempts: 2, initialBackoffMs: 100 },
      });
      signaling.emitPeers(['a']);
      await room.join();

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();
      expect(room.getMemberState('b')).toBe('reconnecting');

      // Newcomer 'c' arrives while 'b' is in recovery backoff; 'b' keeps its slot.
      signaling.emitPeers(['a', 'c', 'b']);
      await flushAsyncWork();
      expect(room.getMemberState('c')).toBeNull();
      expect(room.getMemberState('b')).toBe('reconnecting');

      await vi.advanceTimersByTimeAsync(100);
      await flushAsyncWork();
      expect(room.pairs.get('b')).toBe(recoveredSession);
      expect(room.pairs.has('c')).toBe(false);

      await room.dispose();
    });

    it('validates pairRecovery options', () => {
      const signaling = createTestRoomSignaling();
      expect(
        () => new P2PRoom({ signaling, peerId: 'a', pairRecovery: 'invalid' }),
      ).toThrow(TypeError);
      expect(
        () =>
          new P2PRoom({
            signaling,
            peerId: 'a',
            pairRecovery: { maxAttempts: 0 },
          }),
      ).toThrow(TypeError);
      expect(
        () =>
          new P2PRoom({
            signaling,
            peerId: 'a',
            pairRecovery: { backoffFactor: 0.5 },
          }),
      ).toThrow(TypeError);
    });

    it('buffers synchronous offer replays and ignores retired offers without recursive rebuilds', async () => {
      const session = createResolvedSession();
      const receivedOffers = [];
      const offer1 = {
        type: 'offer',
        sdp: 'v=0\r\no=- 111111 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:AA\r\n',
      };
      const offer2 = {
        type: 'offer',
        sdp: 'v=0\r\no=- 222222 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 BB:BB\r\n',
      };
      let rawOnOffer = null;

      sessionMocks.joinP2PSession.mockImplementation(async ({ signaling }) => {
        signaling.onOffer((offer) => receivedOffers.push(offer));
        return session;
      });

      const signaling = createTestRoomSignaling({
        createPeerSignaling: vi.fn(() => ({
          ...createPairSignaling(),
          onOffer: vi.fn((callback) => {
            rawOnOffer = callback;
            // Synchronous replay of an old offer followed by a newer offer.
            callback(offer1);
            callback(offer2);
            return () => {
              if (rawOnOffer === callback) rawOnOffer = null;
            };
          }),
        })),
      });

      const room = await joinP2PRoom({
        signaling,
        peerId: 'b',
        pairRecovery: { maxAttempts: 1 },
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      expect(signaling.createPeerSignaling).toHaveBeenCalledTimes(1);
      expect(sessionMocks.joinP2PSession).toHaveBeenCalledTimes(1);
      expect(receivedOffers).toEqual([offer2]);

      // A late replay of the retired offer1 must be ignored.
      rawOnOffer(offer1);
      await flushAsyncWork();
      expect(sessionMocks.joinP2PSession).toHaveBeenCalledTimes(1);

      // A later ICE-restart offer from the retained peer connection still passes through.
      const offer2Restart = {
        type: 'offer',
        sdp: 'v=0\r\no=- 222222 3 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 BB:BB\r\n',
      };
      rawOnOffer(offer2Restart);
      expect(receivedOffers).toEqual([offer2, offer2Restart]);

      await room.dispose();
    });

    it('does not retire the retained connection identity when replay contains two versions of the same PC offer', async () => {
      const session = createResolvedSession();
      const receivedOffers = [];
      const offerV1 = {
        type: 'offer',
        sdp: 'v=0\r\no=- 333333 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 CC:CC\r\n',
      };
      const offerV2 = {
        type: 'offer',
        sdp: 'v=0\r\no=- 333333 3 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 CC:CC\r\n',
      };
      const offerV3 = {
        type: 'offer',
        sdp: 'v=0\r\no=- 333333 4 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 CC:CC\r\n',
      };
      let rawOnOffer = null;

      sessionMocks.joinP2PSession.mockImplementation(async ({ signaling }) => {
        signaling.onOffer((offer) => receivedOffers.push(offer));
        return session;
      });

      const signaling = createTestRoomSignaling({
        createPeerSignaling: vi.fn(() => ({
          ...createPairSignaling(),
          onOffer: vi.fn((callback) => {
            rawOnOffer = callback;
            callback(offerV1);
            callback(offerV2);
            return () => {
              if (rawOnOffer === callback) rawOnOffer = null;
            };
          }),
        })),
      });

      const room = await joinP2PRoom({ signaling, peerId: 'b' });
      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      rawOnOffer(offerV3);
      expect(receivedOffers).toEqual([offerV2, offerV3]);

      await room.dispose();
    });

    it('preserves a manual reconnectMember triggered synchronously from an error listener', async () => {
      const startupError = new Error('initial startup failed');
      const manualSession = createResolvedSession();
      sessionMocks.startP2PSession
        .mockRejectedValueOnce(startupError)
        .mockResolvedValueOnce(manualSession);

      const signaling = createTestRoomSignaling();
      let manualReconnectPromise = null;
      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        pairRecovery: false,
      });
      room.on('error', ({ memberId }) => {
        if (!manualReconnectPromise) {
          manualReconnectPromise = room.reconnectMember(memberId);
        }
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();
      await expect(manualReconnectPromise).resolves.toBeUndefined();

      expect(room.pairs.get('b')).toBe(manualSession);
      expect(room.getMemberState('b')).toBe('connected');

      await room.dispose();
    });

    it('emits dataChannelClose when pair teardown removes a registered data channel', async () => {
      const session = createResolvedSession();
      const channel = new EventTarget();
      channel.readyState = 'open';
      session.dataChannel = channel;
      sessionMocks.startP2PSession.mockResolvedValueOnce(session);

      const signaling = createTestRoomSignaling();
      const closed = [];
      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        pairRecovery: false,
        onDataChannelClose: (detail) => closed.push(detail),
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();
      expect(room.dataChannels.get('b')).toBe(channel);

      session.emit('disconnected', {
        reason: 'failed',
        iceRecoveryScheduled: false,
      });

      expect(room.dataChannels.has('b')).toBe(false);
      expect(closed).toEqual([{ peerId: 'b', memberId: 'b', channel }]);

      await room.dispose();
    });

    it('keeps a manual reconnectMember started synchronously from dataChannelClose during failure teardown', async () => {
      const initialSession = createResolvedSession();
      const rebuiltSession = createResolvedSession();
      const channel = new EventTarget();
      channel.readyState = 'open';
      initialSession.dataChannel = channel;
      sessionMocks.startP2PSession
        .mockResolvedValueOnce(initialSession)
        .mockResolvedValueOnce(rebuiltSession);

      const signaling = createTestRoomSignaling();
      const failedEvents = [];
      let reconnectPromise = null;
      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        pairRecovery: false,
        onPairReconnectFailed: (detail) => failedEvents.push(detail),
        onDataChannelClose: ({ memberId }) => {
          if (!reconnectPromise) {
            reconnectPromise = room.reconnectMember(memberId);
          }
        },
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      initialSession.emit('disconnected', {
        reason: 'failed',
        iceRecoveryScheduled: false,
      });

      await expect(reconnectPromise).resolves.toBeUndefined();
      expect(room.pairs.get('b')).toBe(rebuiltSession);
      expect(room.getMemberState('b')).toBe('connected');
      expect(failedEvents).toEqual([]);

      await room.dispose();
    });

    it('retains a replacement offer when onDataChannelClose synchronously calls reconnectMember', async () => {
      const initialSession = createResolvedSession();
      const rebuiltSession = createResolvedSession();
      const channel = new EventTarget();
      channel.readyState = 'open';
      initialSession.dataChannel = channel;
      const receivedOffers = [];
      const sendIceRestartRequest = vi.fn();
      let rawOnOffer = null;
      let reconnectPromise = null;

      sessionMocks.joinP2PSession
        .mockImplementationOnce(async ({ signaling }) => {
          signaling.onOffer((offer) => receivedOffers.push(['first', offer]));
          return initialSession;
        })
        .mockImplementationOnce(async ({ signaling }) => {
          signaling.onOffer((offer) => receivedOffers.push(['second', offer]));
          return rebuiltSession;
        });

      const signaling = createTestRoomSignaling({
        createPeerSignaling: vi.fn(() => ({
          ...createPairSignaling(),
          sendIceRestartRequest,
          onIceRestartRequest: vi.fn(),
          onOffer: vi.fn((callback) => {
            rawOnOffer = callback;
            return () => {
              if (rawOnOffer === callback) rawOnOffer = null;
            };
          }),
        })),
      });

      const room = await joinP2PRoom({
        signaling,
        peerId: 'b',
        onDataChannelClose: ({ memberId }) => {
          if (!reconnectPromise) {
            reconnectPromise = room.reconnectMember(memberId);
          }
        },
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      const offer1 = {
        type: 'offer',
        sdp: 'v=0\r\no=- 111111 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:AA\r\n',
      };
      const offer2 = {
        type: 'offer',
        sdp: 'v=0\r\no=- 222222 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 BB:BB\r\n',
      };

      rawOnOffer(offer1);
      rawOnOffer(offer2);
      await expect(reconnectPromise).resolves.toBeUndefined();

      expect(sessionMocks.joinP2PSession).toHaveBeenCalledTimes(2);
      expect(room.pairs.get('a')).toBe(rebuiltSession);
      expect(receivedOffers).toEqual([
        ['first', offer1],
        ['second', offer2],
      ]);
      expect(sendIceRestartRequest).not.toHaveBeenCalled();

      await room.dispose();
    });

    it('handles sync and async pair signaling close errors without interrupting teardown of other members', async () => {
      const sessionB = createResolvedSession();
      const sessionC = createResolvedSession();
      sessionMocks.startP2PSession
        .mockResolvedValueOnce(sessionB)
        .mockResolvedValueOnce(sessionC);

      const closeB = vi.fn(() => {
        throw new Error('sync close boom');
      });
      const closeC = vi.fn(() => Promise.reject(new Error('async close boom')));
      const signaling = createTestRoomSignaling({
        createPeerSignaling: vi.fn(({ remotePeerId }) => ({
          ...createPairSignaling(),
          close: remotePeerId === 'b' ? closeB : closeC,
        })),
      });

      const room = await joinP2PRoom({ signaling, peerId: 'a' });
      signaling.emitPeers(['a', 'b', 'c']);
      await flushAsyncWork();

      await expect(room.leave()).resolves.toBeUndefined();
      await flushAsyncWork();

      expect(closeB).toHaveBeenCalledTimes(1);
      expect(closeC).toHaveBeenCalledTimes(1);
      expect(sessionB.dispose).toHaveBeenCalledTimes(1);
      expect(sessionC.dispose).toHaveBeenCalledTimes(1);
      expect(room.pairs.size).toBe(0);

      await room.dispose();
    });

    it('uses the latest presence snapshot when a listener updates presence reentrantly during _syncMembers', async () => {
      sessionMocks.startP2PSession.mockImplementation(async () =>
        createResolvedSession(),
      );
      const signaling = createTestRoomSignaling();
      let reentered = false;

      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        onMemberStateChange: ({ memberId, state }) => {
          if (!reentered && memberId === 'b' && state === 'connecting') {
            reentered = true;
            signaling.emitPeers(['a', 'c']);
          }
        },
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      expect(room.pairs.has('c')).toBe(true);
      expect(room.getMemberState('c')).toBe('connected');
      expect(room.pairs.has('b')).toBe(false);
      expect(room.getMemberState('b')).toBeNull();

      await room.dispose();
    });

    it('routes synchronous transport setup errors through pair recovery without interrupting sibling members', async () => {
      vi.useFakeTimers();
      const sessionB = createResolvedSession();
      const sessionC = createResolvedSession();
      sessionMocks.joinP2PSession.mockResolvedValue(sessionB);
      sessionMocks.startP2PSession.mockResolvedValue(sessionC);

      const closeBroken = vi.fn();
      let attemptsForA = 0;
      const signaling = createTestRoomSignaling({
        createPeerSignaling: vi.fn(({ remotePeerId }) => {
          if (remotePeerId === 'a') {
            attemptsForA += 1;
            if (attemptsForA === 1) {
              return {
                ...createPairSignaling(),
                close: closeBroken,
                onOffer: vi.fn(() => {
                  throw new Error('onOffer setup boom');
                }),
              };
            }
          }
          return createPairSignaling();
        }),
      });
      const errors = [];

      const room = await joinP2PRoom({
        signaling,
        peerId: 'b',
        pairRecovery: { maxAttempts: 2, initialBackoffMs: 50 },
        onError: (detail) => errors.push(detail),
      });

      signaling.emitPeers(['a', 'b', 'c']);
      await flushAsyncWork();

      expect(closeBroken).toHaveBeenCalledTimes(1);
      expect(room.pairs.get('c')).toBe(sessionC);
      expect(room.getMemberState('a')).toBe('reconnecting');
      expect(errors).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(50);
      await flushAsyncWork();

      expect(attemptsForA).toBe(2);
      expect(room.pairs.get('a')).toBe(sessionB);
      expect(room.getMemberState('a')).toBe('connected');

      await room.dispose();
    });

    it('does not leave a connecting state if onMemberJoined disposes the room', async () => {
      sessionMocks.startP2PSession.mockResolvedValue(createResolvedSession());
      const signaling = createTestRoomSignaling();
      let room;
      room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        onMemberJoined: () => {
          void room.dispose();
        },
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      expect(room.state).toBe('closed');
      expect(room.getMemberState('b')).toBeNull();
      expect(room.memberStates().size).toBe(0);
    });

    it.each([0, 8000])(
      'settles reconnectMember if sending the rebuild request fails (startTimeoutMs: %i)',
      async (startTimeoutMs) => {
        const pending = createDeferred();
        sessionMocks.joinP2PSession
          .mockResolvedValueOnce(createResolvedSession())
          .mockImplementationOnce(() => pending.promise);

        const sendError = new Error('relay send failed');
        const signaling = createTestRoomSignaling({
          createPeerSignaling: vi.fn(() => ({
            ...createPairSignaling(),
            sendIceRestartRequest: vi.fn(() => Promise.reject(sendError)),
            onIceRestartRequest: vi.fn(),
          })),
        });

        const room = await joinP2PRoom({
          signaling,
          peerId: 'b',
          startTimeoutMs,
          pairRecovery: false,
        });

        signaling.emitPeers(['a', 'b']);
        await flushAsyncWork();

        await expect(room.reconnectMember('a')).rejects.toThrow(
          'relay send failed',
        );
        expect(room.getMemberState('a')).toBe('failed');

        // A session that still finishes starting is disposed, not leaked.
        const lateSession = createResolvedSession();
        pending.resolve(lateSession);
        await flushAsyncWork();
        expect(lateSession.dispose).toHaveBeenCalledOnce();
        expect(room.pairs.has('a')).toBe(false);

        await room.dispose();
      },
    );

    it('charges remote rebuild requests to the active recovery budget', async () => {
      vi.useFakeTimers();
      const finalAttempt = createDeferred();
      sessionMocks.startP2PSession
        .mockResolvedValueOnce(createResolvedSession())
        .mockRejectedValueOnce(new Error('start failed'))
        .mockRejectedValueOnce(new Error('start failed'))
        .mockImplementationOnce(() => finalAttempt.promise)
        .mockRejectedValue(new Error('start failed'));

      let restartHandler = null;
      const signaling = createTestRoomSignaling({
        createPeerSignaling: vi.fn(() => ({
          ...createPairSignaling(),
          sendIceRestartRequest: vi.fn(),
          onIceRestartRequest: vi.fn((callback) => {
            restartHandler = callback;
          }),
        })),
      });
      const onPairReconnectFailed = vi.fn();
      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        pairRecovery: { maxAttempts: 2, initialBackoffMs: 1000 },
        onPairReconnectFailed,
      });

      signaling.emitPeers(['a', 'b']);
      await vi.advanceTimersByTimeAsync(0);
      expect(room.getMemberState('b')).toBe('connected');

      // Rebuild of a healthy pair starts a budget; its failure schedules retry 2.
      restartHandler({ requestId: 'r1', rebuild: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(room.getMemberState('b')).toBe('reconnecting');

      // A second request replaces that retry instead of resetting the budget.
      restartHandler({ requestId: 'r2', rebuild: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(room.getMemberState('b')).toBe('failed');
      expect(onPairReconnectFailed).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(20000);
      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(3);

      // After giving up, a remote request gets one final attempt.
      restartHandler({ requestId: 'r3', rebuild: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(4);
      expect(room.getMemberState('b')).toBe('reconnecting');

      // Requests while that last attempt is in flight do not restart it.
      restartHandler({ requestId: 'r4', rebuild: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(4);

      finalAttempt.reject(new Error('start failed'));
      await vi.advanceTimersByTimeAsync(0);
      expect(room.getMemberState('b')).toBe('failed');

      // The final attempt is used; further requests are ignored.
      restartHandler({ requestId: 'r5', rebuild: true });
      await vi.advanceTimersByTimeAsync(20000);
      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(4);
      expect(room.getMemberState('b')).toBe('failed');

      await room.dispose();
    });

    it('rejects a manual reconnect superseded from a peerConnection listener', async () => {
      const first = createResolvedSession();
      const second = createResolvedSession();
      const third = createResolvedSession();
      sessionMocks.startP2PSession
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(second)
        .mockResolvedValueOnce(third);

      const signaling = createTestRoomSignaling();
      const room = await joinP2PRoom({ signaling, peerId: 'a' });
      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      let nested = null;
      room.on('peerConnection', () => {
        if (room.pairs.get('b') === second) nested = room.reconnectMember('b');
      });

      await expect(room.reconnectMember('b')).rejects.toMatchObject({
        name: 'AbortError',
      });
      await expect(nested).resolves.toBeUndefined();
      expect(room.pairs.get('b')).toBe(third);

      await room.dispose();
    });

    it('allows a final remote attempt again after the member reconnects', async () => {
      vi.useFakeTimers();
      const recovered = createResolvedSession();
      sessionMocks.startP2PSession
        .mockResolvedValueOnce(createResolvedSession())
        .mockRejectedValueOnce(new Error('start failed'))
        .mockRejectedValueOnce(new Error('start failed'))
        .mockResolvedValueOnce(recovered)
        .mockRejectedValue(new Error('start failed'));

      let restartHandler = null;
      const signaling = createTestRoomSignaling({
        createPeerSignaling: vi.fn(() => ({
          ...createPairSignaling(),
          sendIceRestartRequest: vi.fn(),
          onIceRestartRequest: vi.fn((callback) => {
            restartHandler = callback;
          }),
        })),
      });
      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        pairRecovery: { maxAttempts: 2, initialBackoffMs: 1000 },
      });
      signaling.emitPeers(['a', 'b']);
      await vi.advanceTimersByTimeAsync(0);

      restartHandler({ requestId: 'r1', rebuild: true });
      await vi.advanceTimersByTimeAsync(0);
      restartHandler({ requestId: 'r2', rebuild: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(room.getMemberState('b')).toBe('failed');

      // The final remote attempt succeeds.
      restartHandler({ requestId: 'r3', rebuild: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(room.getMemberState('b')).toBe('connected');

      // A later local failure exhausts a new episode.
      recovered.emit('disconnected', { reason: 'failed' });
      await vi.advanceTimersByTimeAsync(20000);
      expect(room.getMemberState('b')).toBe('failed');
      const calls = sessionMocks.startP2PSession.mock.calls.length;

      // That episode still gets its own final remote attempt.
      restartHandler({ requestId: 'r4', rebuild: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(calls + 1);

      await room.dispose();
    });

    it('ignores a replayed failed offer while a fresh remote connection is active', async () => {
      vi.useFakeTimers();
      let rawOnOffer = null;
      const failedOffer = {
        type: 'offer',
        sdp: 'v=0\r\no=- 555555 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 EE:EE\r\n',
      };
      const freshOffer = {
        type: 'offer',
        sdp: 'v=0\r\no=- 666666 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 FF:FF\r\n',
      };
      const freshSession = createResolvedSession();

      sessionMocks.joinP2PSession
        .mockImplementationOnce(async ({ signaling }) => {
          signaling.onOffer(() => {});
          rawOnOffer(failedOffer);
          throw new Error('connect timeout');
        })
        .mockImplementationOnce(async ({ signaling }) => {
          signaling.onOffer(() => {});
          return freshSession;
        });

      const signaling = createTestRoomSignaling({
        createPeerSignaling: vi.fn(() => ({
          ...createPairSignaling(),
          onOffer: vi.fn((callback) => {
            rawOnOffer = callback;
          }),
        })),
      });
      const room = await joinP2PRoom({ signaling, peerId: 'b' });

      signaling.emitPeers(['a', 'b']);
      await vi.advanceTimersByTimeAsync(0);
      expect(room.getMemberState('a')).toBe('reconnecting');

      rawOnOffer(freshOffer);
      await vi.advanceTimersByTimeAsync(0);
      expect(room.pairs.get('a')).toBe(freshSession);

      rawOnOffer(failedOffer);
      await vi.advanceTimersByTimeAsync(0);
      expect(sessionMocks.joinP2PSession).toHaveBeenCalledTimes(2);
      expect(freshSession.dispose).not.toHaveBeenCalled();
      expect(room.pairs.get('a')).toBe(freshSession);

      await room.dispose();
    });

    it('keeps the replacement data channel when a dataChannel listener reconnects the member', async () => {
      const oldChannel = Object.assign(new EventTarget(), {
        readyState: 'connecting',
      });
      const newChannel = Object.assign(new EventTarget(), {
        readyState: 'connecting',
      });
      const firstSession = createResolvedSession();
      firstSession.dataChannel = oldChannel;
      const secondSession = createResolvedSession();
      secondSession.dataChannel = newChannel;
      sessionMocks.startP2PSession
        .mockResolvedValueOnce(firstSession)
        .mockImplementationOnce(async ({ onDataChannel }) => {
          onDataChannel({ channel: newChannel });
          return secondSession;
        });

      const signaling = createTestRoomSignaling();
      const room = await joinP2PRoom({ signaling, peerId: 'a' });
      room.on('dataChannel', ({ channel }) => {
        if (channel === oldChannel) void room.reconnectMember('b');
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();
      await flushAsyncWork();
      expect(room.dataChannels.get('b')).toBe(newChannel);

      oldChannel.dispatchEvent(new Event('close'));
      expect(room.dataChannels.get('b')).toBe(newChannel);

      await room.dispose();
    });

    it('rejects reconnectMember on a FAILED pair at registration unless ICE recovery is pending', async () => {
      const failedNoIce = createResolvedSession();
      failedNoIce.state = 'failed';
      failedNoIce._willScheduleIceRecovery = () => false;

      const failedWithIce = createResolvedSession();
      failedWithIce.state = 'failed';
      failedWithIce._willScheduleIceRecovery = () => true;

      sessionMocks.startP2PSession
        .mockResolvedValueOnce(createResolvedSession())
        .mockResolvedValueOnce(failedNoIce)
        .mockResolvedValueOnce(failedWithIce);

      const signaling = createTestRoomSignaling();
      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        pairRecovery: false,
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      await expect(room.reconnectMember('b')).rejects.toMatchObject({
        code: P2P_ERROR_CODES.CONNECTION_FAILED,
      });
      expect(room.pairs.has('b')).toBe(false);
      expect(room.getMemberState('b')).toBe('failed');

      await expect(room.reconnectMember('b')).resolves.toBeUndefined();
      expect(room.pairs.get('b')).toBe(failedWithIce);
      expect(room.getMemberState('b')).toBe('reconnecting');

      await room.dispose();
    });

    it('ignores exact replays of a failed joiner offer during backoff while accepting a new ICE-restart offer', async () => {
      vi.useFakeTimers();
      const failedAttempt = new Error('connect timeout');
      const recoveredSession = createResolvedSession();
      let rawOnOffer = null;
      const offerA = {
        type: 'offer',
        sdp: 'v=0\r\no=- 444444 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 DD:DD\r\na=ice-ufrag:u1\r\n',
      };
      const offerARestart = {
        type: 'offer',
        sdp: 'v=0\r\no=- 444444 3 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 DD:DD\r\na=ice-ufrag:u2\r\n',
      };

      sessionMocks.joinP2PSession
        .mockImplementationOnce(async ({ signaling }) => {
          signaling.onOffer(() => {});
          rawOnOffer(offerA);
          throw failedAttempt;
        })
        .mockResolvedValueOnce(recoveredSession);

      const signaling = createTestRoomSignaling({
        createPeerSignaling: vi.fn(() => ({
          ...createPairSignaling(),
          onOffer: vi.fn((callback) => {
            rawOnOffer = callback;
            return () => {
              if (rawOnOffer === callback) rawOnOffer = null;
            };
          }),
        })),
      });

      const room = await joinP2PRoom({
        signaling,
        peerId: 'b',
        pairRecovery: { maxAttempts: 2, initialBackoffMs: 200 },
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();
      expect(room.getMemberState('a')).toBe('reconnecting');
      expect(sessionMocks.joinP2PSession).toHaveBeenCalledTimes(1);

      // Exact duplicate replay of failed offerA must be ignored during backoff.
      rawOnOffer(offerA);
      await flushAsyncWork();
      expect(sessionMocks.joinP2PSession).toHaveBeenCalledTimes(1);

      // A newer ICE-restart offer from the same PC still triggers rebuild immediately.
      rawOnOffer(offerARestart);
      await flushAsyncWork();
      expect(sessionMocks.joinP2PSession).toHaveBeenCalledTimes(2);
      expect(room.pairs.get('a')).toBe(recoveredSession);

      await room.dispose();
    });

    it('guards reentrant reconnectMember calls from pairReconnecting and memberStateChange(connected) listeners', async () => {
      vi.useFakeTimers();
      const secondManual = createResolvedSession();
      const postConnectManual = createDeferred();

      sessionMocks.startP2PSession
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce(secondManual)
        .mockImplementationOnce(() => postConnectManual.promise);

      const signaling = createTestRoomSignaling();
      const pairReconnected = [];
      let triggeredFirst = false;
      let triggeredSecond = false;
      let triggeredPostConnect = false;
      let firstReconnect = null;
      let secondReconnect = null;
      let postConnectReconnect = null;

      const room = await joinP2PRoom({
        signaling,
        peerId: 'a',
        pairRecovery: { maxAttempts: 2, initialBackoffMs: 50 },
        onPairReconnecting: ({ memberId, reason }) => {
          if (reason === 'start-failed' && !triggeredFirst) {
            triggeredFirst = true;
            firstReconnect = room.reconnectMember(memberId);
          } else if (reason === 'manual' && !triggeredSecond) {
            triggeredSecond = true;
            secondReconnect = room.reconnectMember(memberId);
          }
        },
        onMemberStateChange: ({ memberId, state }) => {
          if (state === 'connected' && !triggeredPostConnect) {
            triggeredPostConnect = true;
            postConnectReconnect = room.reconnectMember(memberId);
          }
        },
        onPairReconnected: (detail) => pairReconnected.push(detail),
      });

      signaling.emitPeers(['a', 'b']);
      await flushAsyncWork();

      // The first manual reconnect was superseded synchronously inside pairReconnecting.
      await expect(firstReconnect).rejects.toMatchObject({ name: 'AbortError' });
      // The second manual reconnect succeeded, then onMemberStateChange('connected')
      // started postConnectReconnect; the stale backoff timer must not fire.
      await expect(secondReconnect).resolves.toBeUndefined();
      expect(pairReconnected).toEqual([]);
      expect(room.getMemberState('b')).toBe('reconnecting');

      await vi.advanceTimersByTimeAsync(200);
      await flushAsyncWork();
      // Only 3 calls total: initial failure + secondManual + postConnectManual
      // (firstReconnect was aborted before calling startP2PSession, and the stale timer was not armed).
      expect(sessionMocks.startP2PSession).toHaveBeenCalledTimes(3);

      postConnectManual.resolve(createResolvedSession());
      await expect(postConnectReconnect).resolves.toBeUndefined();
      expect(pairReconnected).toHaveLength(1);
      expect(room.getMemberState('b')).toBe('connected');

      // Leaving removes the member's attempt token entry.
      signaling.emitPeers(['a']);
      await flushAsyncWork();
      expect(room._memberTokens.has('b')).toBe(false);

      await room.dispose();
    });
  });
});
