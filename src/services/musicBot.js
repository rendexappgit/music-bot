/**
 * Music Bot Service (Standalone Microservice)
 *
 * Manages per-channel music bot instances using @livekit/rtc-node.
 * Based on jubbio.js AudioPlayer pattern: AudioSource + AudioFrame + captureFrame().
 *
 * Pipeline: yt-dlp/direct URL → ffmpeg (s16le PCM) → AudioFrame → LiveKit AudioSource
 *
 * Key differences from monolith version:
 * - No Redis access — queue managed by main API
 * - No WebSocket broadcast — main API handles it
 * - Token provided externally by main API
 * - Track-end notifies main API via HTTP callback
 */

const { spawn } = require('child_process');
const { hrtime } = require('process');
const { Room, RoomEvent, LocalAudioTrack, AudioSource, AudioFrame, TrackPublishOptions, TrackSource, EncryptionType } = require('@livekit/rtc-node');

const config = require('../config');
// Track URLs come from end users: see urlSafety.js for the SSRF guards.
const { startStereoRelay } = require('./stereoSignal');
const { YTDLP_EXTRACTORS, isSafeRemoteUrl, isExtractorUrl, assertPublicHost, openPublicStream } = require('./urlSafety');

// Audio settings (48kHz stereo — LiveKit standard)
const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const FRAME_DURATION_MS = 20;
const SAMPLES_PER_FRAME = (SAMPLE_RATE * FRAME_DURATION_MS) / 1000; // 960
const FRAME_SIZE_BYTES = SAMPLES_PER_FRAME * CHANNELS * 2; // 3840 bytes per frame (16-bit)
// The native AudioSource holds this much audio and paces playout itself: captureFrame() waits while it is full,
// so frames are fed as fast as it accepts them (a JS timer per 20ms frame let it run dry: gaps, crackles).
const NATIVE_QUEUE_MS = 200;

// Buffer thresholds
const MIN_BUFFER_FRAMES = 75;   // ~1.5 seconds — start playback after this many buffered

// Active bot instances per channel
const activeBots = new Map();

// ── Voice E2EE ──
// The room key is agreed with the people in the channel (protocol: ./e2ee.mjs, a copy of the app's packages/e2ee).
// Signals go through the API: out via the callback URL (event 'e2ee_signal'), in via POST /bot/e2ee. Frame keys
// match livekit-client's: the key is set as the UTF-8 bytes of its hex string (PBKDF2-SHA256, salt
// 'LKFrameEncryptionKey', like the web's string keys), slot epoch % 16, no ratcheting. Same as @rendex/sdk/voice.
const E2EE_OPTIONS = {
  encryptionType: EncryptionType.GCM,
  // A sharedKey here is what puts the native key provider in shared-key mode (else setSharedKey keys are never used:
  // MISSING_KEY). It is a random placeholder in slot 0 that nobody else has; the agreed room key goes in its own slot.
  keyProviderOptions: { sharedKey: new Uint8Array(require('crypto').randomBytes(32)), ratchetSalt: new TextEncoder().encode('LKFrameEncryptionKey'), ratchetWindowSize: 0, failureTolerance: -1 },
};

// rtc-node's FrameCryptor.setKeyIndex leaves out trackSid, which the FFI requires ("required field not set"):
// list the cryptors and send the request ourselves. Same module instances as the package (absolute paths).
// rtc-node 1.x: protos come from @livekit/rtc-ffi-bindings (protobuf-es v1 classes). Same as @rendex/sdk/voice.
const LK_DIST = require('path').dirname(require.resolve('@livekit/rtc-node'));
const { FfiClient } = require(`${LK_DIST}/ffi_client.cjs`);
const { E2eeRequest } = require(require.resolve('@livekit/rtc-ffi-bindings', { paths: [LK_DIST] }));

function setOwnKeyIndex(room, identity, keyIndex) {
  const roomHandle = room.e2eeManager.roomHandle;
  const e2ee = (message) => FfiClient.instance.request({ message: { case: 'e2ee', value: new E2eeRequest({ roomHandle, message }) } });
  const res = e2ee({ case: 'managerGetFrameCryptors', value: {} });
  console.log(`[MusicBot] E2EE slot ${keyIndex}; cryptors:`, res.message.value.frameCryptors.map((c) => `${c.participantIdentity}/${c.trackSid}/k${c.keyIndex}/${c.enabled ? 'on' : 'off'}`).join(' '));
  for (const c of res.message.value.frameCryptors) {
    if (c.participantIdentity !== identity || !c.trackSid) continue;
    e2ee({ case: 'cryptorSetKeyIndex', value: { participantIdentity: identity, trackSid: c.trackSid, keyIndex } });
  }
}

async function startRoomE2EE(room, send) {
  const { E2EESession, keyIndex, toHex } = await import('../e2ee.mjs');
  const identity = room.localParticipant.identity;
  let slot = null;
  // Our track encrypts with the newest key (the slot is per participant; re-applied once the track is published)
  const applySlot = () => {
    if (slot === null) return;
    try { setOwnKeyIndex(room, identity, slot); } catch (err) { console.error('[MusicBot] E2EE key index:', err.message); }
  };
  const s = new E2EESession({
    room: room.name,
    identity,
    randomBytes: (n) => new Uint8Array(require('crypto').randomBytes(n)), // Node < 19 has no globalThis.crypto
    send,
    onKey: (key, epoch) => {
      slot = keyIndex(epoch);
      console.log(`[MusicBot] E2EE key epoch ${epoch} -> slot ${slot}`);
      room.e2eeManager.keyProvider.setSharedKey(new TextEncoder().encode(toHex(key)), slot);
      applySlot();
    },
  });
  // Diagnostics: the native side's per-participant encryption state (OK, MISSING_KEY, ENCRYPTION_FAILED, ...)
  const STATES = ['NEW', 'OK', 'ENCRYPTION_FAILED', 'DECRYPTION_FAILED', 'MISSING_KEY', 'KEY_RATCHETED', 'INTERNAL_ERROR'];
  const onFfi = (ev) => {
    const re = ev.message.case === 'roomEvent' && ev.message.value;
    if (!re || re.roomHandle !== room.e2eeManager.roomHandle || re.message.case !== 'e2eeStateChanged') return;
    console.log(`[MusicBot] E2EE state ${re.message.value.participantIdentity}: ${STATES[re.message.value.state] ?? re.message.value.state}`);
  };
  FfiClient.instance.on('ffi_event', onFfi);
  room.once(RoomEvent.Disconnected, () => FfiClient.instance.off('ffi_event', onFfi));
  room.on(RoomEvent.ParticipantConnected, (p) => s.participantJoined(p.identity))
    .on(RoomEvent.ParticipantDisconnected, (p) => s.participantLeft(p.identity))
    .on(RoomEvent.LocalTrackPublished, applySlot);
  s.start([...room.remoteParticipants.keys()]);
  return s;
}

class MusicBot {
  /**
   * @param {string} channelId - Voice channel UUID
   * @param {string} livekitUrl - LiveKit WebSocket URL (e.g., wss://ws.rendex.app)
   * @param {string} token - LiveKit access token (generated by main API)
   * @param {string} callbackUrl - URL to POST when track ends
   */
  constructor(channelId, livekitUrl, token, callbackUrl, e2ee = false) {
    this.channelId = channelId;
    this.e2ee = e2ee; // the API says the channel is end-to-end encrypted
    this.e2eeSession = null;
    this.livekitUrl = livekitUrl;
    this.token = token;
    this.callbackUrl = callbackUrl;
    this.roomName = `voice-${channelId}`;
    this.identity = `music-bot-${channelId}`;

    // LiveKit
    this.room = null;
    this.audioSource = null;
    this.audioTrack = null;
    this.isPublished = false;

    // Playback state
    this.ffmpegProcess = null;
    this.frameQueue = [];
    this.leftoverBuffer = null;
    this.playbackTimeout = null;
    this.nextFrameTime = BigInt(0);
    this.isPlaybackLoopRunning = false;
    this.ffmpegDone = false;
    this.framesPlayed = 0;

    this.isPlaying = false;
    this.isPaused = false;
    this.isJoined = false;
    this.playStartTime = null;
    this.pauseOffset = 0;
    this._destroyed = false;

    // Auto-leave timers
    this._emptyRoomTimer = null;   // 20s timer when room has no real users
    this._idleTimer = null;        // Timer when bot is not playing anything
    this._emptyRoomTimerCancelled = false; // Flag to prevent race condition
    this._idleTimerCancelled = false;      // Flag to prevent race condition
    this._EMPTY_ROOM_TIMEOUT = 20000; // 20 seconds
    this._IDLE_TIMEOUT = 30000;       // 30 seconds idle timeout
    this._PAUSE_TIMEOUT = 5 * 60_000; // paused this long: stop everything and leave the room
  }

  /**
   * Join the LiveKit room and set up AudioSource for publishing.
   * Uses the token provided by the main API.
   */
  async join() {
    if (this.isJoined) return;

    console.log(`[MusicBot:${this.channelId}] Joining room ${this.roomName}...`);
    console.log(`[MusicBot:${this.channelId}] LiveKit URL: ${this.livekitUrl}`);
    console.log(`[MusicBot:${this.channelId}] Token (first 20): ${this.token?.substring(0, 20)}...`);

    this.room = new Room();

    this.room.on(RoomEvent.Disconnected, (reason) => {
      console.log(`[MusicBot:${this.channelId}] Room disconnected, reason: ${reason}`);
      this.isJoined = false;
      this.isPublished = false;
    });

    try {
      console.log(`[MusicBot:${this.channelId}] Calling room.connect()...`);
      const connectStart = Date.now();

      // Signaling via the stereo relay (see stereoSignal.js), else the music is published as mono speech Opus
      this.signalRelay?.close();
      this.signalRelay = await startStereoRelay(this.livekitUrl);
      // Add a 15s timeout to prevent room.connect() from hanging forever
      const connectPromise = this.room.connect(this.signalRelay.url, this.token, {
        autoSubscribe: false,
        ...(this.e2ee ? { e2ee: E2EE_OPTIONS } : {}),
      });
      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => reject(new Error('room.connect() timed out after 15s')), 15000);
      });

      await Promise.race([connectPromise, timeoutPromise]);
      console.log(`[MusicBot:${this.channelId}] room.connect() resolved! (${Date.now() - connectStart}ms)`);
    } catch (connectErr) {
      console.error(`[MusicBot:${this.channelId}] room.connect() FAILED:`, connectErr.message);
      console.error(`[MusicBot:${this.channelId}] Full error:`, connectErr);
      // Clean up the room on failure
      try { await this.room.disconnect(); } catch {}
      this.room = null;
      this.signalRelay?.close();
      this.signalRelay = null;
      throw connectErr;
    }

    // Encrypted from the first frame: LiveKit drops frames it has no key for until the agreement gives one
    this.e2eeSession?.stop(); // a rejoin after the room dropped
    if (this.e2ee) this.e2eeSession = await startRoomE2EE(this.room, (payload, to) => this._sendE2EE(payload, to));

    try {
      console.log(`[MusicBot:${this.channelId}] Creating AudioSource...`);
      this.audioSource = new AudioSource(SAMPLE_RATE, CHANNELS, NATIVE_QUEUE_MS);
      console.log(`[MusicBot:${this.channelId}] AudioSource created`);

      console.log(`[MusicBot:${this.channelId}] Creating LocalAudioTrack...`);
      this.audioTrack = LocalAudioTrack.createAudioTrack('music', this.audioSource);
      console.log(`[MusicBot:${this.channelId}] LocalAudioTrack created`);

      // Hi-fi music: 320kbps Opus stereo (the relay makes it stereo), no DTX (silence detection kills music), no RED (redundant encoding overhead)
      const publishOptions = new TrackPublishOptions({
        source: TrackSource.SOURCE_MICROPHONE,
        audioEncoding: { maxBitrate: BigInt(320000) },
        dtx: false,
        red: false,
      });

      if (this.room.localParticipant) {
        console.log(`[MusicBot:${this.channelId}] Publishing track...`);
        await this.room.localParticipant.publishTrack(this.audioTrack, publishOptions);
        this.isPublished = true;
        console.log(`[MusicBot:${this.channelId}] Audio track published!`);
      } else {
        console.error(`[MusicBot:${this.channelId}] No localParticipant after connect!`);
      }
    } catch (publishErr) {
      console.error(`[MusicBot:${this.channelId}] Publish FAILED:`, publishErr.message);
      console.error(`[MusicBot:${this.channelId}] Full error:`, publishErr);
      throw publishErr;
    }

    this.isJoined = true;
    console.log(`[MusicBot:${this.channelId}] Join complete - isJoined: true, isPublished: ${this.isPublished}`);

    // Track participants for auto-leave on empty room
    this._setupParticipantTracking();
  }

  /**
   * Set up participant tracking for auto-leave when room is empty.
   * Counts non-bot participants; if 0, starts a 20s timer to auto-leave.
   */
  _setupParticipantTracking() {
    if (!this.room) return;

    const checkParticipantCount = () => {
      if (!this.room || this._destroyed) return;
      // Count remote participants (all are real users — bot is local)
      const remoteCount = this.room.remoteParticipants?.size || 0;
      console.log(`[MusicBot:${this.channelId}] Participant check: ${remoteCount} remote participants`);

      if (remoteCount === 0) {
        this._startEmptyRoomTimer();
      } else {
        this._clearEmptyRoomTimer();
      }
    };

    this.room.on(RoomEvent.ParticipantConnected, () => {
      console.log(`[MusicBot:${this.channelId}] Participant connected`);
      checkParticipantCount();
    });

    this.room.on(RoomEvent.ParticipantDisconnected, () => {
      console.log(`[MusicBot:${this.channelId}] Participant disconnected`);
      checkParticipantCount();
    });

    // Initial check
    checkParticipantCount();
  }

  /**
   * Start 20s timer to auto-leave when room is empty (no real users).
   */
  _startEmptyRoomTimer() {
    if (this._emptyRoomTimer || this._destroyed) return;
    this._emptyRoomTimerCancelled = false;
    console.log(`[MusicBot:${this.channelId}] Room empty — starting ${this._EMPTY_ROOM_TIMEOUT / 1000}s auto-leave timer`);
    this._emptyRoomTimer = setTimeout(async () => {
      if (this._destroyed || this._emptyRoomTimerCancelled) return;
      // Double-check: room still empty?
      const remoteCount = this.room?.remoteParticipants?.size || 0;
      if (remoteCount > 0) {
        console.log(`[MusicBot:${this.channelId}] Timer fired but room has ${remoteCount} participants — skipping auto-leave`);
        this._emptyRoomTimer = null;
        return;
      }
      console.log(`[MusicBot:${this.channelId}] Room still empty after timeout — auto-leaving`);
      await this._autoLeave('room_empty');
    }, this._EMPTY_ROOM_TIMEOUT);
  }

  _clearEmptyRoomTimer() {
    if (this._emptyRoomTimer) {
      clearTimeout(this._emptyRoomTimer);
      this._emptyRoomTimer = null;
      this._emptyRoomTimerCancelled = true;
      console.log(`[MusicBot:${this.channelId}] Empty room timer cleared (user joined)`);
    }
  }

  /**
   * Start idle timer — if bot is not playing, auto-leave after timeout.
   */
  _startIdleTimer() {
    this._clearIdleTimer();
    if (this._destroyed) return;
    this._idleTimerCancelled = false;
    console.log(`[MusicBot:${this.channelId}] Starting idle timer (${this._IDLE_TIMEOUT / 1000}s)`);
    this._idleTimer = setTimeout(async () => {
      if (this._destroyed || this._idleTimerCancelled) return;
      // Check every possible sign of activity before leaving
      const isBusy = this.isPlaying || this.isPaused
        || (this.frameQueue && this.frameQueue.length > 0)
        || this.ffmpegProcess !== null;
      if (isBusy) {
        console.log(`[MusicBot:${this.channelId}] Idle timer fired but bot is busy (playing=${this.isPlaying}, paused=${this.isPaused}, buffer=${this.frameQueue?.length || 0}, ffmpeg=${!!this.ffmpegProcess}) — skipping`);
        return;
      }
      console.log(`[MusicBot:${this.channelId}] Idle timeout — auto-leaving`);
      await this._autoLeave('idle');
    }, this._IDLE_TIMEOUT);
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
      this._idleTimerCancelled = true;
    }
  }

  /**
   * Auto-leave: stop playback, notify API via callback, then leave and remove self from activeBots.
   */
  async _autoLeave(reason) {
    if (this._destroyed) return;
    this._stopPlayback();

    // Notify main API so it can update queue state and broadcast
    if (this.callbackUrl) {
      try {
        await fetch(this.callbackUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${config.serviceSecret}`,
          },
          body: JSON.stringify({
            channelId: this.channelId,
            event: 'bot_auto_left',
            reason,
          }),
        });
      } catch (err) {
        console.error(`[MusicBot:${this.channelId}] Auto-leave callback error:`, err.message);
      }
    }

    // Remove self from activeBots and disconnect
    await removeBot(this.channelId);
  }

  _sendE2EE(payload, to) {
    if (!this.callbackUrl || this._destroyed) return;
    fetch(this.callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${config.serviceSecret}` },
      body: JSON.stringify({ channelId: this.channelId, event: 'e2ee_signal', to: to || null, payload }),
    }).catch((err) => console.error(`[MusicBot:${this.channelId}] E2EE signal error:`, err.message));
  }

  /** A signal from someone in the room, relayed by the API (`from` = their LiveKit identity) */
  receiveE2EE(from, payload) {
    this.e2eeSession?.receive(from, payload);
  }

  /**
   * Leave the LiveKit room and cleanup
   */
  async leave() {
    this._destroyed = true;
    this.e2eeSession?.stop();
    this.e2eeSession = null;
    this._clearEmptyRoomTimer();
    this._clearIdleTimer();
    this._stopPlayback();

    if (this.room) {
      try { await this.room.disconnect(); } catch {}
      this.room = null;
    }
    this.signalRelay?.close();
    this.signalRelay = null;

    this.audioSource = null;
    this.audioTrack = null;
    this.isPublished = false;
    this.isJoined = false;
    this.isPlaying = false;
    this.isPaused = false;

    console.log(`[MusicBot:${this.channelId}] Left room`);
  }

  /**
   * Update the token (in case main API sends a refreshed token)
   */
  updateToken(newToken) {
    this.token = newToken;
  }

  /**
   * Update the callback URL
   */
  updateCallbackUrl(newCallbackUrl) {
    this.callbackUrl = newCallbackUrl;
  }

  /**
   * Play a track using yt-dlp/direct URL + ffmpeg → PCM → AudioFrame pipeline
   * @param {string} trackUrl - Full URL (YouTube, Bandcamp) or direct audio URL
   */
  async play(trackUrl, httpHeaders) {
    console.log(`[MusicBot:${this.channelId}] Play: ${trackUrl}`);

    // Direct audio files are fetched by us (guarded); anything else must be a supported yt-dlp source.
    const isDirect = this._isDirectAudioUrl(trackUrl);
    if (!(isDirect ? isSafeRemoteUrl(trackUrl) : isExtractorUrl(trackUrl))) {
      throw new Error('Track URL not allowed');
    }

    if (!this.isJoined) {
      await this.join();
    }

    this._stopPlayback();
    this._clearIdleTimer(); // Playing now — no idle timeout

    this.isPlaying = true;
    this.isPaused = false;
    this.playStartTime = Date.now();
    this.pauseOffset = 0;

    try {
      let audioUrl = trackUrl;
      let inputStream = null;
      if (isDirect) {
        // Fetched here, not by ffmpeg: every redirect hop is re-validated and only public IPs are dialed
        inputStream = await openPublicStream(trackUrl, httpHeaders || null);
      } else {
        console.log(`[MusicBot:${this.channelId}] Getting audio URL via yt-dlp...`);
        audioUrl = await this._getAudioUrl(trackUrl);
        if (!audioUrl) throw new Error('Could not get audio URL');
        if (!isSafeRemoteUrl(audioUrl)) throw new Error('Audio URL not allowed');
        // ffmpeg fetches extractor output itself (HLS needs it); the host must at least resolve publicly
        await assertPublicHost(audioUrl);
      }

      const isHLS = !inputStream && audioUrl.includes('m3u8');
      this.currentSource = { trackUrl, audioUrl, isDirect, isHLS, httpHeaders: httpHeaders || null };
      console.log(`[MusicBot:${this.channelId}] Audio URL obtained (direct: ${isDirect}, HLS: ${isHLS})`);

      // Start ffmpeg → PCM frame pipeline
      await this._startPipeline(audioUrl, isHLS, httpHeaders || null, inputStream);
    } catch (error) {
      console.error(`[MusicBot:${this.channelId}] Play error:`, error.message);
      this.isPlaying = false;
      throw error;
    }
  }

  /**
   * Get audio stream URL via yt-dlp (YouTube, Bandcamp page URLs only — direct URLs never get here)
   * @param {string} trackUrl - Page URL already checked by isExtractorUrl()
   */
  _getAudioUrl(trackUrl) {
    return new Promise((resolve, reject) => {
      const args = [
        '-f', 'bestaudio',
        '-g',
        '--no-playlist',
        '--no-warnings',
        // No generic extractor: a redirect to an arbitrary/internal host can't be fetched
        '--use-extractors', YTDLP_EXTRACTORS,
      ];

      args.push('--', trackUrl);

      const proc = spawn('yt-dlp', args);

      let stdout = '';
      let stderr = '';
      let settled = false;

      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { proc.kill('SIGTERM'); } catch {}
          reject(new Error('yt-dlp timed out after 30s'));
        }
      }, 30000);

      proc.stdout.on('data', (data) => { stdout += data.toString(); });
      proc.stderr.on('data', (data) => { stderr += data.toString(); });

      proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (code !== 0) {
          console.error(`[MusicBot:${this.channelId}] yt-dlp error:`, stderr.trim());
          // A code the API passes on to the app (shown as a readable message)
          reject(new Error(/DRM protected/i.test(stderr) ? 'SONG_DRM_PROTECTED' : `yt-dlp exited with code ${code}`));
        } else {
          resolve(stdout.trim());
        }
      });

      proc.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`yt-dlp not found: ${err.message}`));
      });
    });
  }

  /**
   * Check if URL is a direct audio file (skip yt-dlp)
   */
  _isDirectAudioUrl(url) {
    if (!url || !url.startsWith('http')) return false;
    const lower = url.toLowerCase();
    // Strip query string for extension check
    const pathOnly = lower.split('?')[0];
    return pathOnly.endsWith('.mp3') || pathOnly.endsWith('.wav') || pathOnly.endsWith('.ogg')
      || pathOnly.endsWith('.m4a') || pathOnly.endsWith('.flac') || pathOnly.endsWith('.opus')
      || lower.includes('/audio/') || lower.includes('r2.dev');
  }

  /**
   * Start ffmpeg process that decodes audio to raw s16le PCM,
   * then feed PCM frames into LiveKit AudioSource via captureFrame().
   */
  async _startPipeline(audioUrl, isHLS = false, httpHeaders = null, inputStream = null, startAt = 0) {
    this.ffmpegDone = false;
    this.frameQueue = [];
    this.leftoverBuffer = null;
    this.framesPlayed = 0;

    // Spawn ffmpeg to produce raw s16le PCM at 48kHz stereo
    // -reconnect flags for direct HTTPS streams; HLS handles reconnection itself

    // Build custom HTTP headers for ffmpeg (e.g. RapidAPI MP3 CDN requires X-RUN header)
    const headerArgs = [];
    if (httpHeaders && typeof httpHeaders === 'object') {
      const headerStr = Object.entries(httpHeaders)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('');
      if (headerStr) headerArgs.push('-headers', headerStr);
    }

    // Restrict protocols so playlists/redirects cannot pull file:, concat:, http: internal targets etc.
    const protocolArgs = ['-protocol_whitelist', 'https,tls,tcp,crypto'];
    // Direct URLs arrive as an already-validated stream on stdin; headers were sent by openPublicStream
    const inputArgs = inputStream
      ? ['-protocol_whitelist', 'pipe', '-i', 'pipe:0']
      : isHLS
        ? [...protocolArgs, ...headerArgs, '-i', audioUrl]
        : [...protocolArgs, '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', ...headerArgs, '-i', audioUrl];

    // Seek: an input option, so ffmpeg jumps there (HTTP range / HLS segment) instead of decoding from 0
    const seekArgs = startAt > 0 ? ['-ss', startAt.toFixed(3)] : [];
    this.ffmpegProcess = spawn('ffmpeg', [
      ...seekArgs,
      ...inputArgs,
      // Flat: no EQ or limiter (they colored and squashed the music); only a high-quality resample to 48 kHz
      '-af', 'aresample=resampler=soxr:precision=28',
      '-f', 's16le',
      '-ar', String(SAMPLE_RATE),
      '-ac', String(CHANNELS),
      '-acodec', 'pcm_s16le',
      '-',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    if (inputStream) {
      this.ffmpegProcess.stdin.on('error', () => {}); // EPIPE when ffmpeg is killed mid-stream
      inputStream.on('error', (err) => console.error(`[MusicBot:${this.channelId}] Audio fetch error:`, err.message));
      inputStream.pipe(this.ffmpegProcess.stdin);
      const proc = this.ffmpegProcess;
      proc.on('close', () => inputStream.destroy());
      proc.on('error', () => inputStream.destroy());
    }

    let stderrBuf = '';

    // Read raw PCM data from ffmpeg stdout and split into frames
    this.ffmpegProcess.stdout.on('data', (chunk) => {
      if (!this.isPlaying && !this.isPaused) return;

      // Prepend any leftover from previous chunk
      if (this.leftoverBuffer && this.leftoverBuffer.length > 0) {
        chunk = Buffer.concat([this.leftoverBuffer, chunk]);
        this.leftoverBuffer = null;
      }

      let offset = 0;
      while (offset + FRAME_SIZE_BYTES <= chunk.length) {
        const frame = chunk.slice(offset, offset + FRAME_SIZE_BYTES);
        const int16Array = new Int16Array(frame.buffer, frame.byteOffset, SAMPLES_PER_FRAME * CHANNELS);

        for (let i = 0; i < int16Array.length; i++) {
          int16Array[i] = frame.readInt16LE(i * 2);
        }

        this.frameQueue.push(new Int16Array(int16Array)); // kopya istiyorsan
        offset += FRAME_SIZE_BYTES;
      }

      // Save leftover bytes for next chunk
      if (offset < chunk.length) {
        this.leftoverBuffer = chunk.slice(offset);
      }
    });

    this.ffmpegProcess.stderr.on('data', (data) => {
      stderrBuf += data.toString();
    });

    const ffmpeg = this.ffmpegProcess;
    ffmpeg.on('close', (code) => {
      if (this.ffmpegProcess !== ffmpeg) return; // replaced by a seek or a new track
      this.ffmpegDone = true;
      this.ffmpegProcess = null;
      if (code !== 0 && code !== null) {
        const lastLines = stderrBuf.split('\n').slice(-5).join('\n');
        console.error(`[MusicBot:${this.channelId}] ffmpeg exited code ${code}:`, lastLines);
      }
      console.log(`[MusicBot:${this.channelId}] ffmpeg closed, queue: ${this.frameQueue.length} frames`);
    });

    this.ffmpegProcess.on('error', (err) => {
      console.error(`[MusicBot:${this.channelId}] ffmpeg spawn error:`, err.message);
    });

    // Wait for buffer to fill before starting playback
    const bufferTimeout = 15000;
    const startTime = Date.now();

    while (this.frameQueue.length < MIN_BUFFER_FRAMES && Date.now() - startTime < bufferTimeout) {
      await new Promise(r => setTimeout(r, 100));
      if (this.ffmpegDone && this.frameQueue.length === 0) {
        throw new Error('ffmpeg failed to produce audio data');
      }
    }

    if (this.frameQueue.length === 0) {
      throw new Error('Timeout waiting for audio data from ffmpeg');
    }

    console.log(`[MusicBot:${this.channelId}] Starting playback with ${this.frameQueue.length} frames buffered`);

    // Start the playback loop
    this.isPlaybackLoopRunning = true;
    this.loopGen = (this.loopGen || 0) + 1;
    this.nextFrameTime = hrtime.bigint();
    this._scheduleNextFrame();
  }

  /**
   * Schedule the next frame to be sent to LiveKit
   */
  _scheduleNextFrame() {
    if (!this.isPlaybackLoopRunning || !this.isPlaying || this.isPaused) return;
    const gen = this.loopGen;

    const now = hrtime.bigint();
    const delayNs = this.nextFrameTime - now;
    const delayMs = Number(delayNs) / 1_000_000;

    if (delayMs > 1) {
      this.playbackTimeout = setTimeout(() => this._processFrame(gen), Math.max(1, delayMs - 1));
    } else {
      setImmediate(() => this._processFrame(gen));
    }
  }

  /**
   * Process a single audio frame: dequeue PCM data and send to LiveKit AudioSource
   */
  async _processFrame(gen) {
    if (gen !== this.loopGen || !this.isPlaybackLoopRunning || !this.isPlaying || this.isPaused) return;

    const bufferSize = this.frameQueue.length;

    if (bufferSize > 0 && this.audioSource) {
      const int16Array = this.frameQueue.shift();
      const audioFrame = new AudioFrame(int16Array, SAMPLE_RATE, CHANNELS, SAMPLES_PER_FRAME);

      try {
        await this.audioSource.captureFrame(audioFrame);
        if (gen !== this.loopGen) return; // paused, skipped or restarted while we waited
        this.framesPlayed++;

        if (this.framesPlayed % 500 === 0) {
          console.log(`[MusicBot:${this.channelId}] Progress: ${this.framesPlayed} frames (~${Math.round(this.framesPlayed * FRAME_DURATION_MS / 1000)}s), buffer: ${bufferSize}`);
        }
      } catch (e) {
        console.error(`[MusicBot:${this.channelId}] captureFrame error:`, e.message);
      }

      // captureFrame() already waited for room in the native queue: send the next frame right away
      this.nextFrameTime = BigInt(0);
      this._scheduleNextFrame();

    } else if (this.ffmpegDone && bufferSize === 0) {
      // Track ended naturally
      console.log(`[MusicBot:${this.channelId}] Track finished (${this.framesPlayed} frames played)`);
      this.isPlaying = false;
      this.isPlaybackLoopRunning = false;
      this._startIdleTimer(); // Start idle timer — if API doesn't send next track, auto-leave
      this._onTrackEnd();

    } else if (bufferSize === 0) {
      // Buffer underrun — wait for more data
      this.nextFrameTime = hrtime.bigint() + BigInt(50_000_000); // wait 50ms
      this._scheduleNextFrame();
    }
  }

  /**
   * Stop ffmpeg and playback loop (keeps room connection alive)
   */
  _stopPlayback() {
    this.isPlaybackLoopRunning = false;
    this._clearPauseTimer();
    this.loopGen = (this.loopGen || 0) + 1;
    this.audioSource?.clearQueue();

    if (this.playbackTimeout) {
      clearTimeout(this.playbackTimeout);
      this.playbackTimeout = null;
    }

    if (this.ffmpegProcess) {
      try { this.ffmpegProcess.kill('SIGTERM'); } catch {}
      this.ffmpegProcess = null;
    }

    this.frameQueue = [];
    this.leftoverBuffer = null;
    this.nextFrameTime = BigInt(0);
    this.ffmpegDone = false;
    this.isPlaying = false;
    this.isPaused = false;

  }

  /**
   * Called when current track ends — notify main API via HTTP callback.
   * The main API will decide what to do next (play next, stop, etc.)
   */
  async _onTrackEnd() {
    if (!this.callbackUrl) {
      console.warn(`[MusicBot:${this.channelId}] No callback URL configured, cannot notify track end`);
      return;
    }

    try {
      console.log(`[MusicBot:${this.channelId}] Track ended, notifying main API...`);
      const response = await fetch(this.callbackUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${config.serviceSecret}`,
        },
        body: JSON.stringify({
          channelId: this.channelId,
          event: 'track_ended',
          framesPlayed: this.framesPlayed,
        }),
      });

      if (!response.ok) {
        console.error(`[MusicBot:${this.channelId}] Callback failed: HTTP ${response.status}`);
      } else {
        console.log(`[MusicBot:${this.channelId}] Callback sent successfully`);
      }
    } catch (error) {
      console.error(`[MusicBot:${this.channelId}] Callback error:`, error.message);
    }
  }

  /**
   * Pause playback
   */
  async pause() {
    if (!this.isPlaying || this.isPaused) return;
    this.isPaused = true;
    this.isPlaybackLoopRunning = false;
    this.loopGen = (this.loopGen || 0) + 1;
    this.audioSource?.clearQueue(); // stop now, not after the queued 200ms
    this._startPauseTimer();
    this.pauseOffset = (Date.now() - this.playStartTime) / 1000;

    if (this.playbackTimeout) {
      clearTimeout(this.playbackTimeout);
      this.playbackTimeout = null;
    }
  }

  // Paused for _PAUSE_TIMEOUT: kill ffmpeg, free the queue and leave the room (the API resets the channel's music state)
  _startPauseTimer() {
    this._clearPauseTimer();
    this._pauseTimer = setTimeout(() => {
      this._pauseTimer = null;
      if (!this.isPaused || this._destroyed) return;
      console.log(`[MusicBot:${this.channelId}] Paused for ${this._PAUSE_TIMEOUT / 60000} min — leaving`);
      this._autoLeave('paused_timeout');
    }, this._PAUSE_TIMEOUT);
  }

  _clearPauseTimer() {
    if (this._pauseTimer) clearTimeout(this._pauseTimer);
    this._pauseTimer = null;
  }

  /**
   * Jump to `seconds` in the current track: restart ffmpeg there. Keeps the paused state.
   */
  async seek(seconds) {
    const src = this.currentSource;
    if (!src || (!this.isPlaying && !this.isPaused)) throw new Error('Nothing playing');
    const t = Math.max(0, Number(seconds) || 0);
    const wasPaused = this.isPaused;
    this._clearPauseTimer();
    this._stopPlayback();
    this.isPlaying = true;
    this.isPaused = false;
    this.playStartTime = Date.now() - t * 1000;
    this.pauseOffset = 0;
    try {
      const inputStream = src.isDirect ? await openPublicStream(src.trackUrl, src.httpHeaders) : null;
      await this._startPipeline(src.audioUrl, src.isHLS, src.httpHeaders, inputStream, t);
    } catch (error) {
      this.isPlaying = false;
      throw error;
    }
    // _startPipeline waited for its buffer: count from now so the position stays t
    this.playStartTime = Date.now() - t * 1000;
    if (wasPaused) await this.pause();
    return this.getPosition();
  }

  /**
   * Resume playback from paused position
   */
  async resume() {
    if (!this.isPaused) return;
    this._clearPauseTimer();

    this.isPaused = false;
    this.isPlaying = true;
    this.isPlaybackLoopRunning = true;
    this.loopGen = (this.loopGen || 0) + 1;
    this.playStartTime = Date.now() - (this.pauseOffset * 1000);
    this.nextFrameTime = hrtime.bigint();
    this._scheduleNextFrame();
  }

  /**
   * Stop playback completely
   */
  async stop() {
    this._stopPlayback();
    this._startIdleTimer(); // Start idle timer after stopping
  }

  /**
   * Get current playback position in seconds
   */
  getPosition() {
    if (this.isPaused) return this.pauseOffset;
    if (!this.isPlaying || !this.playStartTime) return 0;
    return (Date.now() - this.playStartTime) / 1000;
  }

  /**
   * Get full status for REST API responses
   */
  getStatus() {
    return {
      channelId: this.channelId,
      active: true,
      isPlaying: this.isPlaying,
      isPaused: this.isPaused,
      isJoined: this.isJoined,
      position: this.getPosition(),
      framesPlayed: this.framesPlayed,
    };
  }
}

// --- Bot Manager ---

function getBot(channelId) {
  return activeBots.get(channelId) || null;
}

function createBot(channelId, livekitUrl, token, callbackUrl, e2ee = false) {
  let bot = activeBots.get(channelId);
  if (bot) {
    bot.updateToken(token);
    bot.updateCallbackUrl(callbackUrl);
    return bot;
  }
  bot = new MusicBot(channelId, livekitUrl, token, callbackUrl, e2ee);
  activeBots.set(channelId, bot);
  return bot;
}

async function removeBot(channelId) {
  const bot = activeBots.get(channelId);
  if (bot) {
    await bot.leave();
    activeBots.delete(channelId);
  }
}

function hasBot(channelId) {
  return activeBots.has(channelId);
}

function getActiveBotChannels() {
  return Array.from(activeBots.keys());
}

module.exports = {
  MusicBot,
  getBot,
  createBot,
  removeBot,
  hasBot,
  getActiveBotChannels,
};
