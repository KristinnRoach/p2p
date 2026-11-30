import { server } from 'vitest/browser';
import { describe, expect, it, vi } from 'vitest';
import { startP2PSession, joinP2PSession } from '../src/session.js';
import { P2P_ERROR_CODES } from '../src/peer.js';
import {
  clearBrowserTabSignalingRoom,
  createBrowserTabSignaling,
} from '../examples/shared/index.js';

const loopbackRtcConfig = { iceServers: [] };
const itNeedsDataChannelLoopback = server.browser === 'firefox' ? it.skip : it;

function createLoopbackSignaling() {
  const offerListeners = { a: null, b: null };
  const answerListeners = { a: null, b: null };
  const candidateListeners = { a: [], b: [] };

  const makeSide = (self, other) => ({
    sendOffer: async (offer) => offerListeners[other]?.(offer),
    sendAnswer: async (answer) => answerListeners[other]?.(answer),
    onOffer: (cb) => {
      offerListeners[self] = cb;
    },
    onAnswer: (cb) => {
      answerListeners[self] = cb;
    },
    sendCandidate: async (candidate) => {
      for (const cb of candidateListeners[other]) cb(candidate);
    },
    onRemoteCandidate: (cb) => {
      candidateListeners[self].push(cb);
    },
  });

  return { a: makeSide('a', 'b'), b: makeSide('b', 'a') };
}

async function waitForOpen(session) {
  if (session.dataChannel?.readyState === 'open') return;
  await new Promise((resolve) => session.once('open', resolve));
}

function createVideoStream(color = '#f00') {
  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 16;
  const ctx = canvas.getContext('2d');
  let frame = 0;
  let animationFrame;
  const paint = () => {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = frame++ % 2 === 0 ? '#000' : '#fff';
    ctx.fillRect(0, 0, 1, 1);
    animationFrame = requestAnimationFrame(paint);
  };
  paint();

  const stream = canvas.captureStream(30);
  const track = stream.getVideoTracks()[0];
  const stop = track.stop.bind(track);
  track.stop = () => {
    cancelAnimationFrame(animationFrame);
    stop();
  };
  return stream;
}

function createVideoTrack(color) {
  return createVideoStream(color).getVideoTracks()[0];
}

function createAudioTrack() {
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  const destination = context.createMediaStreamDestination();
  oscillator.connect(destination);
  oscillator.start();

  const track = destination.stream.getAudioTracks()[0];
  const stop = track.stop.bind(track);
  track.stop = () => {
    oscillator.stop();
    void context.close();
    stop();
  };
  return track;
}

function waitForRemoteStream(session) {
  if (session.remoteStream) return Promise.resolve(session.remoteStream);
  return new Promise((resolve) => {
    session.once('remoteStream', ({ stream }) => resolve(stream));
  });
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function waitForVideoColor(video, expected) {
  await waitFor(() => video.videoWidth > 0 && video.readyState >= 2);
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  await waitFor(() => {
    ctx.drawImage(video, 0, 0, 1, 1);
    const [red, green, blue] = ctx.getImageData(0, 0, 1, 1).data;
    if (expected === 'red') return red > green * 2 && red > blue * 2;
    if (expected === 'green') return green > red * 2 && green > blue * 2;
    return blue > red * 2 && blue > green * 2;
  });
}

describe('P2P session helpers', () => {
  it('forwards ICE recovery events unchanged', async () => {
    const { a, b } = createLoopbackSignaling();
    const [host, guest] = await Promise.all([
      startP2PSession({
        signaling: a,
        rtcConfig: loopbackRtcConfig,
        iceRecovery: {},
      }),
      joinP2PSession({
        signaling: b,
        rtcConfig: loopbackRtcConfig,
        iceRecovery: {},
      }),
    ]);
    const detail = {
      attempt: 1,
      maxAttempts: 3,
      reason: 'failed',
      nextDelayMs: 0,
    };
    const received = vi.fn();
    host.on('iceReconnecting', received);

    host.peer._emit('iceReconnecting', detail);

    expect(received).toHaveBeenCalledWith(detail, expect.any(CustomEvent));
    host.dispose();
    guest.dispose();
  });

  it('delivers reserved audio and nullable video slots in both directions', async () => {
    const { a, b } = createLoopbackSignaling();
    const slots = [
      { id: 'microphone', kind: 'audio', track: null },
      { id: 'primary-video', kind: 'video', track: null },
    ];
    const [host, guest] = await Promise.all([
      startP2PSession({
        signaling: a,
        localTrackSlots: slots,
        rtcConfig: loopbackRtcConfig,
      }),
      joinP2PSession({
        signaling: b,
        localTrackSlots: slots,
        rtcConfig: loopbackRtcConfig,
      }),
    ]);
    const hostAudioTrack = createAudioTrack();
    const guestAudioTrack = createAudioTrack();
    const redTrack = createVideoTrack('#f00');
    const greenTrack = createVideoTrack('#0f0');
    const blueTrack = createVideoTrack('#00f');
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;

    try {
      const remoteStream = await waitForRemoteStream(guest);
      const hostRemoteStream = await waitForRemoteStream(host);
      await Promise.all([
        host.setLocalTrack('microphone', hostAudioTrack),
        guest.setLocalTrack('microphone', guestAudioTrack),
      ]);
      await waitFor(() =>
        [remoteStream, hostRemoteStream].every(
          (stream) =>
            stream.getAudioTracks()[0]?.readyState === 'live' &&
            stream.getVideoTracks()[0]?.readyState === 'live',
        ),
      );
      const receiverTrack = remoteStream.getVideoTracks()[0];
      expect(receiverTrack).toBeDefined();
      video.srcObject = remoteStream;

      await host.setLocalTrack('primary-video', redTrack);
      await video.play();
      await waitForVideoColor(video, 'red');
      expect(remoteStream.getVideoTracks()[0]).toBe(receiverTrack);

      await host.setLocalTrack('primary-video', greenTrack);
      await waitForVideoColor(video, 'green');
      expect(remoteStream.getVideoTracks()[0]).toBe(receiverTrack);

      await host.setLocalTrack('primary-video', null);
      expect(remoteStream.getVideoTracks()[0]).toBe(receiverTrack);
      expect(receiverTrack.readyState).toBe('live');

      await host.setLocalTrack('primary-video', blueTrack);
      await waitForVideoColor(video, 'blue');
      expect(remoteStream.getVideoTracks()[0]).toBe(receiverTrack);

      const hostReceiverTrack = hostRemoteStream.getVideoTracks()[0];
      video.srcObject = hostRemoteStream;
      await guest.setLocalTrack('primary-video', redTrack);
      await video.play();
      await waitForVideoColor(video, 'red');
      expect(hostRemoteStream.getVideoTracks()[0]).toBe(hostReceiverTrack);
    } finally {
      video.pause();
      video.srcObject = null;
      host.dispose();
      guest.dispose();
      hostAudioTrack.stop();
      guestAudioTrack.stop();
      redTrack.stop();
      greenTrack.stop();
      blueTrack.stop();
    }
  });

  it('exposes the live peer connection with slot senders stable across setLocalTrack', async () => {
    const { a, b } = createLoopbackSignaling();
    const slots = [{ id: 'camera', kind: 'video', track: null }];
    const [host, guest] = await Promise.all([
      startP2PSession({
        signaling: a,
        localTrackSlots: slots,
        rtcConfig: loopbackRtcConfig,
      }),
      joinP2PSession({
        signaling: b,
        localTrackSlots: slots,
        rtcConfig: loopbackRtcConfig,
      }),
    ]);
    const track = createVideoTrack('#f00');

    try {
      const pc = host.peerConnection;
      expect(pc).toBe(host.peer.pc);
      expect(pc).toBeInstanceOf(RTCPeerConnection);

      const [sender] = pc.getSenders();
      const params = sender.getParameters();
      params.encodings[0].maxBitrate = 250_000;
      await sender.setParameters(params);

      await host.setLocalTrack('camera', track);
      expect(pc.getSenders()).toEqual([sender]);
      expect(sender.track).toBe(track);
      expect(sender.getParameters().encodings[0].maxBitrate).toBe(250_000);
    } finally {
      host.dispose();
      guest.dispose();
      track.stop();
    }
  });

  it('reserves nullable same-kind slots and replaces them independently', async () => {
    const { a, b } = createLoopbackSignaling();
    const hostPromise = startP2PSession({
      signaling: a,
      localTrackSlots: [
        { id: 'primary-video', kind: 'video', track: null },
        { id: 'secondary-video', kind: 'video', track: null },
      ],
      rtcConfig: loopbackRtcConfig,
    });
    const guestPromise = joinP2PSession({
      signaling: b,
      localTrackSlots: [
        { id: 'primary-video', kind: 'video', track: null },
        { id: 'secondary-video', kind: 'video', track: null },
      ],
      rtcConfig: loopbackRtcConfig,
    });
    const [host, guest] = await Promise.all([hostPromise, guestPromise]);
    const first = createVideoTrack();
    const replacement = createVideoTrack();
    const second = createVideoTrack();

    try {
      const primarySender = host.peer._localTrackSenders.get('primary-video');
      const secondarySender =
        host.peer._localTrackSenders.get('secondary-video');

      expect(primarySender).toBeDefined();
      expect(secondarySender).toBeDefined();
      expect(primarySender).not.toBe(secondarySender);
      expect(primarySender.track).toBeNull();
      expect(secondarySender.track).toBeNull();

      await host.setLocalTrack('primary-video', first);
      expect(primarySender.track).toBe(first);
      expect(secondarySender.track).toBeNull();

      await host.setLocalTrack('primary-video', replacement);
      expect(primarySender.track).toBe(replacement);

      await host.setLocalTrack('primary-video', null);
      expect(primarySender.track).toBeNull();
      await host.setLocalTrack('primary-video', first);
      expect(primarySender.track).toBe(first);

      await host.setLocalTrack('secondary-video', second);
      expect(primarySender.track).toBe(first);
      expect(secondarySender.track).toBe(second);
    } finally {
      host.dispose();
      guest.dispose();
      first.stop();
      replacement.stop();
      second.stop();
    }
  });

  itNeedsDataChannelLoopback(
    'start and join a data-channel session with the friendly API',
    async () => {
      const { a, b } = createLoopbackSignaling();
      const [host, guest] = await Promise.all([
        startP2PSession({
          signaling: a,
          dataChannel: true,
          rtcConfig: loopbackRtcConfig,
        }),
        joinP2PSession({
          signaling: b,
          dataChannel: true,
          rtcConfig: loopbackRtcConfig,
        }),
      ]);

      try {
        await waitForOpen(host);
        const received = new Promise((resolve) => {
          guest.once('message', ({ data }) => resolve(data));
        });

        host.send('hello from session');

        expect(await received).toBe('hello from session');
        expect(host.role).toBe('initiator');
        expect(guest.role).toBe('joiner');
      } finally {
        host.dispose();
        guest.dispose();
      }
    },
  );

  itNeedsDataChannelLoopback(
    'delivers initiator media tracks to the joiner',
    async () => {
      const { a, b } = createLoopbackSignaling();
      const initiatorStream = createVideoStream();
      const joinerStream = createVideoStream();
      const [host, guest] = await Promise.all([
        startP2PSession({
          signaling: a,
          localStream: initiatorStream,
          rtcConfig: loopbackRtcConfig,
        }),
        joinP2PSession({
          signaling: b,
          localStream: joinerStream,
          rtcConfig: loopbackRtcConfig,
        }),
      ]);

      try {
        const guestRemoteStream = await waitForRemoteStream(guest);
        const onLateRemoteStream = vi.fn();
        guest.on('remoteStream', onLateRemoteStream);

        expect(guestRemoteStream.getVideoTracks()).toHaveLength(1);
        expect(guestRemoteStream.getVideoTracks()[0].readyState).toBe('live');
        expect(onLateRemoteStream).toHaveBeenCalledWith(
          expect.objectContaining({ stream: guestRemoteStream }),
          expect.any(CustomEvent),
        );
      } finally {
        host.dispose();
        guest.dispose();
        for (const track of initiatorStream.getTracks()) track.stop();
        for (const track of joinerStream.getTracks()) track.stop();
      }
    },
  );

  itNeedsDataChannelLoopback(
    'delivers initiator media tracks when using browser tab signaling',
    async () => {
      const roomId = `test-${crypto.randomUUID()}`;
      clearBrowserTabSignalingRoom(roomId);
      const hostSignaling = createBrowserTabSignaling({
        roomId,
        role: 'host',
      });
      const guestSignaling = createBrowserTabSignaling({
        roomId,
        role: 'guest',
      });
      const initiatorStream = createVideoStream();
      const joinerStream = createVideoStream();

      const [host, guest] = await Promise.all([
        startP2PSession({
          signaling: hostSignaling,
          localStream: initiatorStream,
          rtcConfig: loopbackRtcConfig,
        }),
        joinP2PSession({
          signaling: guestSignaling,
          localStream: joinerStream,
          rtcConfig: loopbackRtcConfig,
        }),
      ]);

      try {
        const guestRemoteStream = await waitForRemoteStream(guest);

        expect(guestRemoteStream.getVideoTracks()).toHaveLength(1);
        expect(guestRemoteStream.getVideoTracks()[0].readyState).toBe('live');
      } finally {
        host.dispose();
        guest.dispose();
        hostSignaling.close();
        guestSignaling.close();
        clearBrowserTabSignalingRoom(roomId);
        for (const track of initiatorStream.getTracks()) track.stop();
        for (const track of joinerStream.getTracks()) track.stop();
      }
    },
  );

  itNeedsDataChannelLoopback(
    'calls onRemoteStream after session resolves',
    async () => {
      const { a, b } = createLoopbackSignaling();
      const initiatorStream = createVideoStream();
      const joinerStream = createVideoStream();
      const onRemoteStream = vi.fn();
      const [host, guest] = await Promise.all([
        startP2PSession({
          signaling: a,
          localStream: initiatorStream,
          rtcConfig: loopbackRtcConfig,
        }),
        joinP2PSession({
          signaling: b,
          localStream: joinerStream,
          rtcConfig: loopbackRtcConfig,
          onRemoteStream,
        }),
      ]);

      try {
        expect(onRemoteStream).toHaveBeenCalledWith(
          expect.objectContaining({
            stream: expect.any(MediaStream),
            track: expect.any(MediaStreamTrack),
          }),
          expect.any(CustomEvent),
        );
        expect(
          onRemoteStream.mock.calls[0][0].stream.getVideoTracks(),
        ).toHaveLength(1);
      } finally {
        host.dispose();
        guest.dispose();
        for (const track of initiatorStream.getTracks()) track.stop();
        for (const track of joinerStream.getTracks()) track.stop();
      }
    },
  );

  itNeedsDataChannelLoopback(
    'calls onRemoteTrack during startup before the session promise resolves',
    async () => {
      const { a, b } = createLoopbackSignaling();
      const initiatorStream = createVideoStream();
      const joinerStream = createVideoStream();
      const onRemoteTrack = vi.fn();
      const [host, guest] = await Promise.all([
        startP2PSession({
          signaling: a,
          localStream: initiatorStream,
          rtcConfig: loopbackRtcConfig,
        }),
        joinP2PSession({
          signaling: b,
          localStream: joinerStream,
          rtcConfig: loopbackRtcConfig,
          onRemoteTrack,
        }),
      ]);

      try {
        expect(onRemoteTrack).toHaveBeenCalledWith(
          expect.objectContaining({
            stream: expect.any(MediaStream),
            track: expect.any(MediaStreamTrack),
          }),
          expect.any(CustomEvent),
        );
      } finally {
        host.dispose();
        guest.dispose();
        for (const track of initiatorStream.getTracks()) track.stop();
        for (const track of joinerStream.getTracks()) track.stop();
      }
    },
  );

  it('assembles a remote stream from receiver tracks when no track event fires', async () => {
    const OriginalRTCPeerConnection = globalThis.RTCPeerConnection;
    const remoteTrack = createVideoStream().getVideoTracks()[0];
    let offerHandler;
    const onRemoteStream = vi.fn();

    class FakePeerConnection extends EventTarget {
      constructor() {
        super();
        this.signalingState = 'stable';
        this.connectionState = 'new';
        this.remoteDescription = null;
        this.localDescription = null;
        this.onicecandidate = null;
        this.receivers = [];
      }

      setRemoteDescription(description) {
        this.remoteDescription = description;
        this.signalingState = 'have-remote-offer';
        this.receivers = [{ track: remoteTrack }];
        return Promise.resolve();
      }

      createAnswer() {
        return Promise.resolve({ type: 'answer', sdp: 'answer-sdp' });
      }

      setLocalDescription(description) {
        this.localDescription = description;
        this.signalingState = 'stable';
        return Promise.resolve();
      }

      addIceCandidate() {
        return Promise.resolve();
      }

      getReceivers() {
        return this.receivers;
      }

      close() {
        this.signalingState = 'closed';
      }
    }

    globalThis.RTCPeerConnection = FakePeerConnection;

    try {
      const sessionPromise = joinP2PSession({
        signaling: {
          sendOffer: vi.fn(),
          sendAnswer: vi.fn(),
          onOffer: (callback) => {
            offerHandler = callback;
          },
          onAnswer: vi.fn(),
          sendCandidate: vi.fn(),
          onRemoteCandidate: vi.fn(),
        },
        onRemoteStream,
      });

      await Promise.resolve();
      offerHandler({ type: 'offer', sdp: 'offer-sdp' });
      const session = await sessionPromise;

      try {
        expect(onRemoteStream).toHaveBeenCalledWith(
          expect.objectContaining({
            stream: expect.any(MediaStream),
            track: remoteTrack,
          }),
          expect.any(CustomEvent),
        );
        expect(session.remoteStream.getTracks()).toContain(remoteTrack);
      } finally {
        session.dispose();
      }
    } finally {
      globalThis.RTCPeerConnection = OriginalRTCPeerConnection;
      remoteTrack.stop();
    }
  });

  itNeedsDataChannelLoopback(
    'calls onDataChannel when the initiator creates a data channel during startup',
    async () => {
      const { a, b } = createLoopbackSignaling();
      const onDataChannel = vi.fn();
      const [host, guest] = await Promise.all([
        startP2PSession({
          signaling: a,
          dataChannel: true,
          rtcConfig: loopbackRtcConfig,
          onDataChannel,
        }),
        joinP2PSession({
          signaling: b,
          rtcConfig: loopbackRtcConfig,
        }),
      ]);

      try {
        expect(onDataChannel).toHaveBeenCalledWith(
          expect.objectContaining({
            channel: expect.any(RTCDataChannel),
          }),
          expect.any(CustomEvent),
        );
        expect(onDataChannel.mock.calls[0][0].channel.label).toBe('data');
      } finally {
        host.dispose();
        guest.dispose();
      }
    },
  );

  itNeedsDataChannelLoopback(
    'calls onDataChannel when the joiner receives a data channel',
    async () => {
      const { a, b } = createLoopbackSignaling();
      let resolveDataChannel;
      const dataChannelReceived = new Promise((resolve) => {
        resolveDataChannel = resolve;
      });
      const onDataChannel = vi.fn((detail) => {
        resolveDataChannel(detail.channel);
      });
      const [host, guest] = await Promise.all([
        startP2PSession({
          signaling: a,
          dataChannel: true,
          rtcConfig: loopbackRtcConfig,
        }),
        joinP2PSession({
          signaling: b,
          rtcConfig: loopbackRtcConfig,
          onDataChannel,
        }),
      ]);

      try {
        const channel = await dataChannelReceived;

        expect(onDataChannel).toHaveBeenCalledWith(
          expect.objectContaining({ channel }),
          expect.any(CustomEvent),
        );
        expect(channel.label).toBe('data');
      } finally {
        host.dispose();
        guest.dispose();
      }
    },
  );

  it('propagates start timeout errors', async () => {
    const { b } = createLoopbackSignaling();

    await expect(
      joinP2PSession({ signaling: b, startTimeoutMs: 1 }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/timed out/),
      code: P2P_ERROR_CODES.START_TIMEOUT,
    });
  });

  it('rejects with a code when the data channel does not open in time', async () => {
    const { a } = createLoopbackSignaling();

    await expect(
      startP2PSession({
        signaling: { ...a, sendOffer: async () => {} },
        dataChannel: true,
        rtcConfig: loopbackRtcConfig,
        dataChannelOpenTimeoutMs: 1,
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/data channel open timed out/),
      code: P2P_ERROR_CODES.DATA_CHANNEL_OPEN_TIMEOUT,
    });
  });

  it('aborts while waiting for the data channel to open', async () => {
    const { a } = createLoopbackSignaling();
    const controller = new AbortController();
    let resolveSendOffer;
    const sendOfferCalled = new Promise((resolve) => {
      resolveSendOffer = resolve;
    });

    const promise = startP2PSession({
      signaling: {
        ...a,
        sendOffer: async () => {
          resolveSendOffer();
        },
      },
      dataChannel: true,
      rtcConfig: loopbackRtcConfig,
      signal: controller.signal,
      dataChannelOpenTimeoutMs: 10000,
    });

    await sendOfferCalled;
    await Promise.resolve();
    controller.abort();

    await expect(promise).rejects.toMatchObject({
      name: 'AbortError',
      code: P2P_ERROR_CODES.ABORTED,
    });
  });

  it('rejects when the peer fails while waiting for data channel open', async () => {
    const OriginalRTCPeerConnection = globalThis.RTCPeerConnection;
    let latestPc;
    let resolveSendOffer;
    const sendOfferCalled = new Promise((resolve) => {
      resolveSendOffer = resolve;
    });

    class FakePeerConnection extends EventTarget {
      constructor() {
        super();
        latestPc = this;
        this.connectionState = 'new';
        this.signalingState = 'stable';
        this.remoteDescription = null;
        this.localDescription = null;
        this.onicecandidate = null;
      }

      createDataChannel(label) {
        const channel = new EventTarget();
        channel.label = label;
        channel.readyState = 'connecting';
        channel.close = vi.fn();
        channel.send = vi.fn();
        return channel;
      }

      createOffer() {
        return Promise.resolve({ type: 'offer', sdp: 'offer-sdp' });
      }

      setLocalDescription(description) {
        this.localDescription = description;
        this.signalingState = 'have-local-offer';
        return Promise.resolve();
      }

      addIceCandidate() {
        return Promise.resolve();
      }

      close() {
        this.connectionState = 'closed';
        this.signalingState = 'closed';
      }
    }

    globalThis.RTCPeerConnection = FakePeerConnection;

    try {
      const promise = startP2PSession({
        signaling: {
          sendOffer: async () => {
            resolveSendOffer();
          },
          sendAnswer: vi.fn(),
          onOffer: vi.fn(),
          onAnswer: vi.fn(),
          sendCandidate: vi.fn(),
          onRemoteCandidate: vi.fn(),
        },
        dataChannel: true,
        dataChannelOpenTimeoutMs: 10000,
      });

      await sendOfferCalled;
      await Promise.resolve();

      latestPc.connectionState = 'failed';
      latestPc.dispatchEvent(new Event('connectionstatechange'));

      await expect(promise).rejects.toMatchObject({
        message: expect.stringMatching(/peer failed before data channel open/),
        code: P2P_ERROR_CODES.CONNECTION_FAILED,
      });
    } finally {
      globalThis.RTCPeerConnection = OriginalRTCPeerConnection;
    }
  });

  it('keeps a connected media session alive and emits a non-fatal error when the data channel times out', async () => {
    const OriginalRTCPeerConnection = globalThis.RTCPeerConnection;
    let latestPc;
    const localStream = createVideoStream();

    class FakePeerConnection extends EventTarget {
      constructor() {
        super();
        latestPc = this;
        this.connectionState = 'new';
        this.signalingState = 'stable';
        this.remoteDescription = null;
        this.localDescription = null;
        this.onicecandidate = null;
      }

      addTrack() {}

      createDataChannel(label) {
        const channel = new EventTarget();
        channel.label = label;
        channel.readyState = 'connecting';
        channel.close = vi.fn();
        channel.send = vi.fn();
        return channel;
      }

      createOffer() {
        return Promise.resolve({ type: 'offer', sdp: 'offer-sdp' });
      }

      setLocalDescription(description) {
        this.localDescription = description;
        this.signalingState = 'have-local-offer';
        return Promise.resolve();
      }

      addIceCandidate() {
        return Promise.resolve();
      }

      getReceivers() {
        return [];
      }

      close() {
        this.connectionState = 'closed';
        this.signalingState = 'closed';
      }
    }

    globalThis.RTCPeerConnection = FakePeerConnection;

    try {
      const session = await startP2PSession({
        signaling: {
          sendOffer: vi.fn(),
          sendAnswer: vi.fn(),
          onOffer: vi.fn(),
          onAnswer: vi.fn(),
          sendCandidate: vi.fn(),
          onRemoteCandidate: vi.fn(),
        },
        localStream,
        dataChannel: true,
        dataChannelOpenTimeoutMs: 25,
      });

      const errors = [];
      session.on('error', (detail) => errors.push(detail));

      // Before connected, the non-fatal timer must not fire prematurely.
      await new Promise((resolve) => setTimeout(resolve, 45));
      expect(errors).toHaveLength(0);
      expect(session.state).toBe('connecting');

      // Once connected, the timeout starts and emits a non-fatal error without closing media.
      latestPc.connectionState = 'connected';
      latestPc.dispatchEvent(new Event('connectionstatechange'));

      await waitFor(() => errors.length === 1, 1000);
      expect(errors[0]).toMatchObject({
        phase: 'datachannel',
        error: {
          code: P2P_ERROR_CODES.DATA_CHANNEL_OPEN_TIMEOUT,
          message: expect.stringMatching(/data channel open timed out/),
        },
      });
      expect(session.state).toBe('connected');
      expect(latestPc.connectionState).toBe('connected');

      session.dispose();
    } finally {
      globalThis.RTCPeerConnection = OriginalRTCPeerConnection;
      for (const track of localStream.getTracks()) track.stop();
    }
  });

  it('disables the non-fatal data-channel timeout when dataChannelOpenTimeoutMs is 0', async () => {
    const OriginalRTCPeerConnection = globalThis.RTCPeerConnection;
    let latestPc;
    const localStream = createVideoStream();

    class FakePeerConnection extends EventTarget {
      constructor() {
        super();
        latestPc = this;
        this.connectionState = 'new';
        this.signalingState = 'stable';
        this.onicecandidate = null;
      }

      addTrack() {}

      createDataChannel(label) {
        const channel = new EventTarget();
        channel.label = label;
        channel.readyState = 'connecting';
        channel.close = vi.fn();
        channel.send = vi.fn();
        return channel;
      }

      createOffer() {
        return Promise.resolve({ type: 'offer', sdp: 'offer-sdp' });
      }

      setLocalDescription() {
        return Promise.resolve();
      }

      addIceCandidate() {
        return Promise.resolve();
      }

      getReceivers() {
        return [];
      }

      close() {
        this.connectionState = 'closed';
      }
    }

    globalThis.RTCPeerConnection = FakePeerConnection;

    try {
      const session = await startP2PSession({
        signaling: {
          sendOffer: vi.fn(),
          sendAnswer: vi.fn(),
          onOffer: vi.fn(),
          onAnswer: vi.fn(),
          sendCandidate: vi.fn(),
          onRemoteCandidate: vi.fn(),
        },
        localStream,
        dataChannel: true,
        dataChannelOpenTimeoutMs: 0,
      });

      const errors = [];
      session.on('error', (detail) => errors.push(detail));

      latestPc.connectionState = 'connected';
      latestPc.dispatchEvent(new Event('connectionstatechange'));
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(errors).toHaveLength(0);
      expect(session.state).toBe('connected');
      session.dispose();
    } finally {
      globalThis.RTCPeerConnection = OriginalRTCPeerConnection;
      for (const track of localStream.getTracks()) track.stop();
    }
  });

  it('allows opting into a fatal data-channel timeout on a media session via dataChannelRequired', async () => {
    const { a } = createLoopbackSignaling();
    const localStream = createVideoStream();

    try {
      await expect(
        startP2PSession({
          signaling: { ...a, sendOffer: async () => {} },
          localStream,
          dataChannel: true,
          dataChannelRequired: true,
          rtcConfig: loopbackRtcConfig,
          dataChannelOpenTimeoutMs: 1,
        }),
      ).rejects.toMatchObject({
        code: P2P_ERROR_CODES.DATA_CHANNEL_OPEN_TIMEOUT,
      });
    } finally {
      for (const track of localStream.getTracks()) track.stop();
    }
  });
});
