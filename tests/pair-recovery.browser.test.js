import { server } from 'vitest/browser';
import { describe, expect, it } from 'vitest';
import {
  joinP2PRoom,
  createRelayPeerSignaling,
  P2P_ERROR_CODES,
} from '../src/index.js';

const loopbackRtcConfig = { iceServers: [] };
const itNeedsDataChannelLoopback = server.browser === 'firefox' ? it.skip : it;

function createVideoStream(color = '#0f0') {
  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 16;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return canvas.captureStream(15);
}

function stopStream(stream) {
  for (const track of stream?.getTracks?.() ?? []) track.stop();
}

async function waitFor(predicate, timeoutMs = 6000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

/**
 * In-memory relay hub that lets tests deliver per-peer presence snapshots
 * independently (to reproduce asymmetric drops where one peer sees a departure
 * and another keeps its old session).
 */
function createAsymmetricRelayHub() {
  const peers = new Set();
  const peerListeners = new Map(); // peerId -> Set<callback>
  const messageListeners = new Map(); // peerId -> Set<callback>

  const notifyPeer = (peerId, memberIds) => {
    const snapshot = {
      members: memberIds.map((memberId) => ({ memberId })),
    };
    for (const cb of peerListeners.get(peerId) ?? []) cb(snapshot);
  };

  const broadcastPresence = () => {
    const memberIds = [...peers];
    for (const peerId of peerListeners.keys()) {
      notifyPeer(peerId, memberIds);
    }
  };

  const createRoomSignalingFor = (ownerId) => {
    if (!peerListeners.has(ownerId)) peerListeners.set(ownerId, new Set());
    if (!messageListeners.has(ownerId)) {
      messageListeners.set(ownerId, new Set());
    }
    return {
      join(peerId) {
        peers.add(peerId);
        broadcastPresence();
      },
      leave(peerId) {
        peers.delete(peerId);
        broadcastPresence();
      },
      onPeers(callback) {
        peerListeners.get(ownerId).add(callback);
        notifyPeer(ownerId, [...peers]);
        return () => peerListeners.get(ownerId)?.delete(callback);
      },
      createPeerSignaling({ localPeerId, remotePeerId }) {
        return createRelayPeerSignaling({
          remotePeerId,
          send(toPeerId, envelope) {
            queueMicrotask(() => {
              for (const cb of messageListeners.get(toPeerId) ?? []) {
                cb(localPeerId, envelope);
              }
            });
          },
          onMessage(callback) {
            messageListeners.get(ownerId).add(callback);
            return () => messageListeners.get(ownerId)?.delete(callback);
          },
        });
      },
    };
  };

  return {
    createRoomSignalingFor,
    emitPresenceTo(peerId, memberIds) {
      notifyPeer(peerId, memberIds);
    },
  };
}

describe('P2PRoom real WebRTC pair recovery', () => {
  itNeedsDataChannelLoopback(
    'recovers cleanly when the joiner drops and rejoins while the initiator keeps its old PC',
    async () => {
      const hub = createAsymmetricRelayHub();
      const streamA = createVideoStream('#f00');
      const streamB = createVideoStream('#00f');

      const roomA = await joinP2PRoom({
        signaling: hub.createRoomSignalingFor('a'),
        peerId: 'a',
        localStream: streamA,
        rtcConfig: loopbackRtcConfig,
        dataChannel: true,
        startTimeoutMs: 400,
        pairRecovery: { maxAttempts: 3, initialBackoffMs: 50 },
      });
      const roomB = await joinP2PRoom({
        signaling: hub.createRoomSignalingFor('b'),
        peerId: 'b',
        localStream: streamB,
        rtcConfig: loopbackRtcConfig,
        dataChannel: true,
        startTimeoutMs: 400,
        pairRecovery: { maxAttempts: 3, initialBackoffMs: 50 },
      });

      try {
        await waitFor(
          () =>
            roomA.getMemberState('b') === 'connected' &&
            roomB.getMemberState('a') === 'connected' &&
            roomA.dataChannels.get('b')?.readyState === 'open' &&
            roomB.dataChannels.get('a')?.readyState === 'open',
        );

        const oldPcA = roomA.getPeerConnection('b');
        const oldPcB = roomB.getPeerConnection('a');
        expect(oldPcA).toBeInstanceOf(RTCPeerConnection);
        expect(oldPcB).toBeInstanceOf(RTCPeerConnection);

        // Reproduce the asymmetric network-drop failure: joiner B sees A drop
        // and reappear, while initiator A never saw B leave and kept oldPcA.
        hub.emitPresenceTo('b', ['b']);
        expect(roomB.pairs.has('a')).toBe(false);
        expect(roomA.getPeerConnection('b')).toBe(oldPcA);

        hub.emitPresenceTo('b', ['a', 'b']);

        // Joiner's first fresh session times out waiting for an offer, then its
        // recovery retry requests a rebuild so initiator A replaces oldPcA.
        await waitFor(
          () =>
            roomA.getPeerConnection('b') !== null &&
            roomA.getPeerConnection('b') !== oldPcA &&
            roomB.getPeerConnection('a') !== null &&
            roomB.getPeerConnection('a') !== oldPcB &&
            roomA.getMemberState('b') === 'connected' &&
            roomB.getMemberState('a') === 'connected' &&
            roomA.dataChannels.get('b')?.readyState === 'open' &&
            roomB.dataChannels.get('a')?.readyState === 'open' &&
            roomA.remoteStreams.has('b') &&
            roomB.remoteStreams.has('a'),
        );

        const received = [];
        roomB.on('dataChannelMessage', ({ data }) => received.push(data));
        roomA.send('b', 'after-asymmetric-recovery');
        await waitFor(() => received.includes('after-asymmetric-recovery'));
      } finally {
        await roomA.dispose();
        await roomB.dispose();
        stopStream(streamA);
        stopStream(streamB);
      }
    },
  );

  itNeedsDataChannelLoopback(
    'rebuilds both sides cleanly when initiator calls reconnectMember while joiner holds its old PC',
    async () => {
      const hub = createAsymmetricRelayHub();
      const streamA = createVideoStream('#f00');
      const streamB = createVideoStream('#00f');

      const roomA = await joinP2PRoom({
        signaling: hub.createRoomSignalingFor('a'),
        peerId: 'a',
        localStream: streamA,
        rtcConfig: loopbackRtcConfig,
        dataChannel: true,
      });
      const roomB = await joinP2PRoom({
        signaling: hub.createRoomSignalingFor('b'),
        peerId: 'b',
        localStream: streamB,
        rtcConfig: loopbackRtcConfig,
        dataChannel: true,
      });

      try {
        await waitFor(
          () =>
            roomA.getMemberState('b') === 'connected' &&
            roomB.getMemberState('a') === 'connected' &&
            roomA.dataChannels.get('b')?.readyState === 'open' &&
            roomB.dataChannels.get('a')?.readyState === 'open',
        );

        const oldPcA = roomA.getPeerConnection('b');
        const oldPcB = roomB.getPeerConnection('a');

        await roomA.reconnectMember('b');

        await waitFor(
          () =>
            roomA.getPeerConnection('b') !== null &&
            roomA.getPeerConnection('b') !== oldPcA &&
            roomB.getPeerConnection('a') !== null &&
            roomB.getPeerConnection('a') !== oldPcB &&
            roomA.getMemberState('b') === 'connected' &&
            roomB.getMemberState('a') === 'connected' &&
            roomA.dataChannels.get('b')?.readyState === 'open' &&
            roomB.dataChannels.get('a')?.readyState === 'open',
        );

        const received = [];
        roomA.on('dataChannelMessage', ({ data }) => received.push(data));
        roomB.send('a', 'after-initiator-reconnect');
        await waitFor(() => received.includes('after-initiator-reconnect'));
      } finally {
        await roomA.dispose();
        await roomB.dispose();
        stopStream(streamA);
        stopStream(streamB);
      }
    },
  );

  itNeedsDataChannelLoopback(
    'falls back from exhausted ICE recovery on initiator to a clean rebuild across both peers',
    async () => {
      const hub = createAsymmetricRelayHub();
      const streamA = createVideoStream('#f00');
      const streamB = createVideoStream('#00f');

      const roomA = await joinP2PRoom({
        signaling: hub.createRoomSignalingFor('a'),
        peerId: 'a',
        localStream: streamA,
        rtcConfig: loopbackRtcConfig,
        dataChannel: true,
        iceRecovery: { maxAttempts: 2 },
        pairRecovery: { maxAttempts: 2, initialBackoffMs: 30 },
      });
      const roomB = await joinP2PRoom({
        signaling: hub.createRoomSignalingFor('b'),
        peerId: 'b',
        localStream: streamB,
        rtcConfig: loopbackRtcConfig,
        dataChannel: true,
        iceRecovery: { maxAttempts: 2 },
        pairRecovery: { maxAttempts: 2, initialBackoffMs: 30 },
      });

      try {
        await waitFor(
          () =>
            roomA.getMemberState('b') === 'connected' &&
            roomB.getMemberState('a') === 'connected' &&
            roomA.dataChannels.get('b')?.readyState === 'open' &&
            roomB.dataChannels.get('a')?.readyState === 'open',
        );

        const oldPcA = roomA.getPeerConnection('b');
        const oldPcB = roomB.getPeerConnection('a');
        const pairA = roomA.pairs.get('b');

        // Simulate initiator exhausting its ICE restart attempts.
        pairA.peer._emit('iceReconnectFailed', {
          attempts: 2,
          reason: 'failed',
          error: new Error('ICE restarts exhausted'),
        });

        await waitFor(
          () =>
            roomA.getPeerConnection('b') !== null &&
            roomA.getPeerConnection('b') !== oldPcA &&
            roomB.getPeerConnection('a') !== null &&
            roomB.getPeerConnection('a') !== oldPcB &&
            roomA.getMemberState('b') === 'connected' &&
            roomB.getMemberState('a') === 'connected' &&
            roomA.dataChannels.get('b')?.readyState === 'open' &&
            roomB.dataChannels.get('a')?.readyState === 'open',
        );
      } finally {
        await roomA.dispose();
        await roomB.dispose();
        stopStream(streamA);
        stopStream(streamB);
      }
    },
  );

  it('keeps media connected on a room pair when dataChannelOpenTimeoutMs elapses without a data channel', async () => {
    const hub = createAsymmetricRelayHub();
    const streamA = createVideoStream('#f00');
    const streamB = createVideoStream('#00f');
    const joinerErrors = [];

    // Initiator does not create a data channel; joiner enables dataChannel with
    // a short timeout on a media call. Media must stay connected and only emit
    // a non-fatal DATA_CHANNEL_OPEN_TIMEOUT error.
    const roomA = await joinP2PRoom({
      signaling: hub.createRoomSignalingFor('a'),
      peerId: 'a',
      localStream: streamA,
      rtcConfig: loopbackRtcConfig,
      dataChannel: false,
    });
    const roomB = await joinP2PRoom({
      signaling: hub.createRoomSignalingFor('b'),
      peerId: 'b',
      localStream: streamB,
      rtcConfig: loopbackRtcConfig,
      dataChannel: true,
      dataChannelOpenTimeoutMs: 50,
      onError: (detail) => joinerErrors.push(detail),
    });

    try {
      await waitFor(
        () =>
          roomA.getMemberState('b') === 'connected' &&
          roomB.getMemberState('a') === 'connected' &&
          roomB.remoteStreams.has('a'),
      );

      await waitFor(() =>
        joinerErrors.some(
          (entry) =>
            entry.error?.code === P2P_ERROR_CODES.DATA_CHANNEL_OPEN_TIMEOUT &&
            entry.phase === 'datachannel',
        ),
      );

      // Connected media session was NOT torn down.
      expect(roomB.getMemberState('a')).toBe('connected');
      expect(roomB.pairs.has('a')).toBe(true);
      expect(roomB.remoteStreams.has('a')).toBe(true);
      expect(roomB.getPeerConnection('a')?.connectionState).toBe('connected');
    } finally {
      await roomA.dispose();
      await roomB.dispose();
      stopStream(streamA);
      stopStream(streamB);
    }
  });

  itNeedsDataChannelLoopback(
    'recovers when the joiner calls reconnectMember after the initiator exhausted recovery',
    async () => {
      const hub = createAsymmetricRelayHub();
      const streamA = createVideoStream('#f00');
      const streamB = createVideoStream('#00f');

      const roomA = await joinP2PRoom({
        signaling: hub.createRoomSignalingFor('a'),
        peerId: 'a',
        localStream: streamA,
        rtcConfig: loopbackRtcConfig,
        dataChannel: true,
        pairRecovery: false,
      });
      const roomB = await joinP2PRoom({
        signaling: hub.createRoomSignalingFor('b'),
        peerId: 'b',
        localStream: streamB,
        rtcConfig: loopbackRtcConfig,
        dataChannel: true,
        pairRecovery: false,
      });

      try {
        await waitFor(
          () =>
            roomA.getMemberState('b') === 'connected' &&
            roomB.getMemberState('a') === 'connected' &&
            roomA.dataChannels.get('b')?.readyState === 'open' &&
            roomB.dataChannels.get('a')?.readyState === 'open',
        );

        const oldPcA = roomA.getPeerConnection('b');

        // Initiator fails with pairRecovery disabled -> enters 'failed' state with no active pair.
        roomA.pairs.get('b').peer._emit('disconnected', {
          reason: 'failed',
          iceRecoveryScheduled: false,
        });
        expect(roomA.pairs.has('b')).toBe(false);
        expect(roomA.getMemberState('b')).toBe('failed');

        // Joiner triggers manual reconnectMember -> initiator's persistent listener rebuilds.
        await roomB.reconnectMember('a');

        await waitFor(
          () =>
            roomA.getPeerConnection('b') !== null &&
            roomA.getPeerConnection('b') !== oldPcA &&
            roomA.getMemberState('b') === 'connected' &&
            roomB.getMemberState('a') === 'connected' &&
            roomA.dataChannels.get('b')?.readyState === 'open' &&
            roomB.dataChannels.get('a')?.readyState === 'open',
        );
      } finally {
        await roomA.dispose();
        await roomB.dispose();
        stopStream(streamA);
        stopStream(streamB);
      }
    },
  );

  it('keeps receive-only joiner media alive when dataChannelOpenTimeoutMs elapses without a data channel', async () => {
    const hub = createAsymmetricRelayHub();
    const streamA = createVideoStream('#f00');
    const joinerErrors = [];

    const roomA = await joinP2PRoom({
      signaling: hub.createRoomSignalingFor('a'),
      peerId: 'a',
      localStream: streamA,
      rtcConfig: loopbackRtcConfig,
      dataChannel: false,
    });
    // Receive-only joiner: no localStream and no localTrackSlots.
    const roomB = await joinP2PRoom({
      signaling: hub.createRoomSignalingFor('b'),
      peerId: 'b',
      rtcConfig: loopbackRtcConfig,
      dataChannel: true,
      dataChannelOpenTimeoutMs: 50,
      onError: (detail) => joinerErrors.push(detail),
    });

    try {
      await waitFor(
        () =>
          roomB.getMemberState('a') === 'connected' &&
          roomB.remoteStreams.has('a'),
      );

      await waitFor(() =>
        joinerErrors.some(
          (entry) =>
            entry.error?.code === P2P_ERROR_CODES.DATA_CHANNEL_OPEN_TIMEOUT &&
            entry.phase === 'datachannel',
        ),
      );

      expect(roomB.getMemberState('a')).toBe('connected');
      expect(roomB.pairs.has('a')).toBe(true);
      expect(roomB.remoteStreams.has('a')).toBe(true);
    } finally {
      await roomA.dispose();
      await roomB.dispose();
      stopStream(streamA);
    }
  });
});
