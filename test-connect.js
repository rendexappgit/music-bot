const { Room, RoomEvent, LocalAudioTrack, AudioSource, AudioFrame, TrackPublishOptions, TrackSource } = require('@livekit/rtc-node');

// Komut satırından: node test-connect.js <url> <token>
// Veya varsayılan olarak bizim sunucu
const URL = process.argv[2] || 'wss://ws.rendex.app';
const TOKEN = process.argv[3] || 'TOKEN_BURAYA';

async function test() {
  console.log('=== @livekit/rtc-node Connection Test ===');
  console.log('URL:', URL);
  console.log('Token (first 30):', TOKEN.substring(0, 30) + '...');
  console.log('');

  const room = new Room();

  room.on(RoomEvent.Disconnected, (reason) => {
    console.log('[DISCONNECTED] reason:', reason);
  });

  // Step 1: Connect
  try {
    console.log('[1] Calling room.connect()...');
    const start = Date.now();
    await room.connect(URL, TOKEN, { autoSubscribe: false });
    console.log(`[1] CONNECTED! (${Date.now() - start}ms)`);
  } catch (err) {
    console.error(`[1] CONNECT FAILED: ${err.message}`);
    console.error(err);
    process.exit(1);
  }

  // Step 2: Create AudioSource
  try {
    console.log('[2] Creating AudioSource(48000, 2)...');
    const audioSource = new AudioSource(48000, 2);
    console.log('[2] AudioSource created');

    console.log('[3] Creating LocalAudioTrack...');
    const audioTrack = LocalAudioTrack.createAudioTrack('test', audioSource);
    console.log('[3] LocalAudioTrack created');

    console.log('[4] Publishing track...');
    const opts = new TrackPublishOptions();
    opts.source = TrackSource.SOURCE_MICROPHONE;
    await room.localParticipant.publishTrack(audioTrack, opts);
    console.log('[4] Track published!');

    // Step 5: Send a few silent frames
    console.log('[5] Sending 50 silent frames...');
    for (let i = 0; i < 50; i++) {
      const silence = new Int16Array(960 * 2); // 20ms of silence
      const frame = new AudioFrame(silence, 48000, 2, 960);
      await audioSource.captureFrame(frame);
    }
    console.log('[5] Frames sent!');

  } catch (err) {
    console.error(`[PUBLISH FAILED] ${err.message}`);
    console.error(err);
  }

  // Cleanup
  console.log('[6] Disconnecting...');
  await room.disconnect();
  console.log('[6] Done!');
  process.exit(0);
}

test();

// Timeout safety
setTimeout(() => {
  console.error('TIMEOUT after 40s');
  process.exit(1);
}, 40000);
