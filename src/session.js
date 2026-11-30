import {
  Peer,
  PEER_STATES,
  P2P_ERROR_CODES,
  connectionStateErrorCode,
  createAbortError,
  createP2PError,
} from './peer.js';
import { attachRemoteStream } from './remote-stream.js';

/**
 * Open a 1:1 WebRTC connection as the initiator (sends the offer).
 * For group calls with multiple peers use {@link joinP2PRoom} instead.
 *
 * @param {Object} options
 * @param {false|Object} [options.iceRecovery=false]
 *   Opt in to bounded ICE restart recovery for the existing connection.
 * @returns {Promise<P2PSession>}
 */
export function startP2PSession(options = {}) {
  return createP2PSession('initiator', options);
}

/**
 * Open a 1:1 WebRTC connection as the joiner (answers the offer).
 * For group calls with multiple peers use {@link joinP2PRoom} instead.
 *
 * @param {Object} options
 * @param {false|Object} [options.iceRecovery=false]
 *   Opt in to bounded ICE restart recovery for the existing connection.
 * @returns {Promise<P2PSession>}
 */
export function joinP2PSession(options = {}) {
  return createP2PSession('joiner', options);
}

async function createP2PSession(role, options) {
  const session = new P2PSession(role, options);
  try {
    await session.ready;
    return session;
  } catch (error) {
    session.dispose();
    throw error;
  }
}

class P2PSession extends EventTarget {
  constructor(role, options = {}) {
    super();
    const {
      signaling,
      localStream = null,
      localTrackSlots = [],
      audioOnly = false,
      dataChannel = false,
      dataChannelLabel = 'data',
      rtcConfig,
      iceRecovery = false,
      iceServersProvider,
      iceServersRefreshMarginMs,
      _iceServersManager,
      startTimeoutMs = 0,
      connectedTimeoutMs = 0,
      dataChannelOpenTimeoutMs = dataChannel ? 10000 : 0,
      dataChannelRequired,
      signal = null,
      onRemoteStream = null,
      onRemoteTrack = null,
      onDataChannel = null,
    } = options;

    this._hasLocalMedia =
      Boolean(localStream) ||
      (Array.isArray(localTrackSlots) && localTrackSlots.length > 0);
    this._dataChannelRequired =
      dataChannelRequired !== undefined
        ? Boolean(dataChannelRequired)
        : undefined;

    this.peer = new Peer({
      role,
      signaling,
      localStream,
      localTrackSlots,
      audioOnly,
      dataChannel,
      dataChannelLabel,
      rtcConfig,
      iceRecovery,
      iceServersProvider,
      iceServersRefreshMarginMs,
      _iceServersManager,
    });
    this._remoteStream = null;
    this._disposed = false;
    this._dcWatchCleanup = null;
    this._cleanups = [];
    this._listenerMap = new Map();

    this._bindPeerEvents();
    this._cleanups.push(
      attachRemoteStream(this.peer, {
        onStream: ({ stream, track, event }) => {
          this._remoteStream = stream;
          this._emit('remoteStream', { stream, track, event });
        },
        onTrack: ({ stream, track, event }) => {
          this._emit('remoteTrack', { stream, track, event });
        },
      }),
    );
    if (onRemoteStream) {
      this._cleanups.push(this.on('remoteStream', onRemoteStream));
    }
    if (onRemoteTrack) {
      this._cleanups.push(this.on('remoteTrack', onRemoteTrack));
    }
    if (onDataChannel) {
      this._cleanups.push(this.on('datachannel', onDataChannel));
    }

    this.ready = this._start({
      startTimeoutMs,
      connectedTimeoutMs,
      dataChannelOpenTimeoutMs,
      signal,
    });
  }

  get role() {
    return this.peer.role;
  }

  get state() {
    return this.peer.state;
  }

  get dataChannel() {
    return this.peer.dataChannel;
  }

  get remoteStream() {
    return this._remoteStream;
  }

  /** The underlying RTCPeerConnection, for advanced sender/stats tuning. */
  get peerConnection() {
    return this.peer.pc;
  }

  send(data) {
    this.peer.send(data);
  }

  setLocalTrack(slotId, track) {
    return this.peer.setLocalTrack(slotId, track);
  }

  dispose() {
    this._disposed = true;
    this._dcWatchCleanup?.();
    this._dcWatchCleanup = null;
    this.peer.dispose();
    for (const cleanup of this._cleanups.splice(0)) {
      cleanup();
    }
  }

  on(type, callback) {
    if (type === 'remoteStream' && this._remoteStream) {
      const detail = { stream: this._remoteStream, track: null, event: null };
      callback(detail, new CustomEvent('remoteStream', { detail }));
    }
    const handler = (event) => callback(event.detail, event);
    this._trackListener(type, callback, handler);
    this.addEventListener(type, handler);
    return () => {
      this.removeEventListener(type, handler);
      this._forgetListener(type, callback, handler);
    };
  }

  once(type, callback) {
    const handler = (event) => {
      this.removeEventListener(type, handler);
      this._forgetListener(type, callback, handler);
      callback(event.detail, event);
    };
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
      for (const handler of handlers) {
        this.removeEventListener(type, handler);
      }
      this._listenerMap.get(type)?.delete(callback);
      return;
    }
    this.removeEventListener(type, callback);
  }

  _bindPeerEvents() {
    for (const type of [
      'statechange',
      'connected',
      'disconnected',
      'iceReconnecting',
      'iceReconnected',
      'iceReconnectFailed',
      'datachannel',
      'open',
      'message',
      'close',
      'error',
      'track',
    ]) {
      this._cleanups.push(
        this.peer.on(type, (detail, event) => {
          this._emit(
            type,
            type.startsWith('ice') ? detail : { ...detail, event },
          );
        }),
      );
    }
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async _start(options) {
    await this.peer.start(options);
    if (options.dataChannelOpenTimeoutMs > 0) {
      const requireDataChannel =
        this._dataChannelRequired ?? !this._hasMedia();
      if (requireDataChannel) {
        await this._waitForDataChannelOpen(
          options.dataChannelOpenTimeoutMs,
          options.signal,
        );
      } else {
        this._watchDataChannelOpen(
          options.dataChannelOpenTimeoutMs,
          options.signal,
        );
      }
    }
  }

  _hasMedia() {
    if (this._hasLocalMedia || this._remoteStream) return true;
    const pc = this.peer.pc;
    if (
      typeof pc?.getReceivers === 'function' &&
      pc.getReceivers().some((receiver) => Boolean(receiver?.track))
    ) {
      return true;
    }
    if (
      typeof pc?.getTransceivers === 'function' &&
      pc
        .getTransceivers()
        .some((transceiver) =>
          Boolean(transceiver?.receiver?.track || transceiver?.sender?.track),
        )
    ) {
      return true;
    }
    return false;
  }

  _observeDataChannelOpen({
    timeoutMs,
    signal = null,
    startOnConnected = false,
    failOnError = false,
    onOpen = () => {},
    onFailure = () => {},
    onTerminal = () => {},
    onAbort = () => {},
  }) {
    let done = false;
    let timer = null;
    let offOpen = () => {};
    let offClose = () => {};
    let offError = () => {};
    let offState = () => {};
    let abortCleanup = () => {};

    const cleanup = () => {
      if (done) return;
      done = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      offOpen();
      offClose();
      offError();
      offState();
      abortCleanup();
    };

    const startTimer = () => {
      if (done || timer) return;
      timer = setTimeout(() => {
        cleanup();
        onFailure(
          createP2PError(
            `P2PSession: data channel open timed out after ${timeoutMs}ms`,
            P2P_ERROR_CODES.DATA_CHANNEL_OPEN_TIMEOUT,
          ),
        );
      }, timeoutMs);
    };

    offOpen = this.once('open', () => {
      cleanup();
      onOpen();
    });
    offClose = this.once('close', () => {
      cleanup();
      onFailure(createDataChannelClosedError());
    });
    if (failOnError) {
      offError = this.once('error', ({ error }) => {
        cleanup();
        onFailure(error);
      });
    }
    offState = this.on('statechange', ({ state }) => {
      if (startOnConnected && state === PEER_STATES.CONNECTED) {
        startTimer();
        return;
      }
      const terminalError = getTerminalPeerError(state);
      if (terminalError) {
        cleanup();
        onTerminal(terminalError);
      }
    });
    if (signal) {
      const abortHandler = () => {
        cleanup();
        onAbort(createAbortError('P2PSession: aborted'));
      };
      signal.addEventListener('abort', abortHandler, { once: true });
      abortCleanup = () => {
        signal.removeEventListener('abort', abortHandler);
      };
    }

    if (!startOnConnected || this.peer.state === PEER_STATES.CONNECTED) {
      startTimer();
    }

    return cleanup;
  }

  _watchDataChannelOpen(timeoutMs, signal = null) {
    if (this._disposed || signal?.aborted) return;
    const readyState = this.peer.dataChannel?.readyState;
    if (readyState === 'open') return;
    if (getTerminalPeerError(this.peer.state)) return;

    this._dcWatchCleanup?.();
    const emitNonFatalError = (error) => {
      this._dcWatchCleanup = null;
      if (
        this._disposed ||
        this.peer.dataChannel?.readyState === 'open' ||
        getTerminalPeerError(this.peer.state)
      ) {
        return;
      }
      this._emit('error', { error, phase: 'datachannel' });
    };

    if (readyState === 'closing' || readyState === 'closed') {
      queueMicrotask(() => emitNonFatalError(createDataChannelClosedError()));
      return;
    }

    const clearCleanup = () => {
      this._dcWatchCleanup = null;
    };
    this._dcWatchCleanup = this._observeDataChannelOpen({
      timeoutMs,
      signal,
      startOnConnected: true,
      failOnError: false,
      onOpen: clearCleanup,
      onFailure: emitNonFatalError,
      onTerminal: clearCleanup,
      onAbort: clearCleanup,
    });
  }

  _waitForDataChannelOpen(timeoutMs, signal = null) {
    const readyState = this.peer.dataChannel?.readyState;
    if (readyState === 'open') return Promise.resolve();
    if (readyState === 'closing' || readyState === 'closed') {
      return Promise.reject(createDataChannelClosedError());
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError('P2PSession: aborted'));
    }
    const terminalError = getTerminalPeerError(this.peer.state);
    if (terminalError) return Promise.reject(terminalError);

    return new Promise((resolve, reject) => {
      this._observeDataChannelOpen({
        timeoutMs,
        signal,
        startOnConnected: false,
        failOnError: true,
        onOpen: resolve,
        onFailure: reject,
        onTerminal: reject,
        onAbort: reject,
      });
    });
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

function createDataChannelClosedError() {
  return createP2PError(
    'P2PSession: data channel closed before open',
    P2P_ERROR_CODES.DATA_CHANNEL_CLOSED,
  );
}

function getTerminalPeerError(state) {
  if (state === PEER_STATES.FAILED || state === PEER_STATES.CLOSED) {
    return createP2PError(
      `P2PSession: peer ${state} before data channel open`,
      connectionStateErrorCode(state),
    );
  }
  return null;
}
