const { getActiveBotChannels } = require('../services/musicBot');
const { Room, RoomEvent, LocalAudioTrack, AudioSource, AudioFrame, TrackPublishOptions, TrackSource } = require('@livekit/rtc-node');

async function healthRoutes(fastify) {
  fastify.get('/health', async () => {
    return {
      ok: true,
      activeBots: getActiveBotChannels().length,
      uptime: process.uptime(),
    };
  });

  // Debug endpoint: test raw LiveKit connection from within the service process
  fastify.post('/test-connect', async (request, reply) => {
    const { livekitUrl, token } = request.body || {};
    if (!livekitUrl || !token) {
      return reply.code(400).send({ ok: false, error: 'Provide livekitUrl and token' });
    }

    const room = new Room();
    const logs = [];
    const log = (msg) => { logs.push(`[${Date.now()}] ${msg}`); console.log(`[test-connect] ${msg}`); };

    log(`URL: ${livekitUrl}`);
    log(`Token (first 20): ${token.substring(0, 20)}...`);

    room.on(RoomEvent.Disconnected, (reason) => {
      log(`Disconnected: ${reason}`);
    });

    try {
      log('Calling room.connect()...');
      const start = Date.now();

      const connectPromise = room.connect(livekitUrl, token, { autoSubscribe: false });
      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => reject(new Error('Timed out after 15s')), 15000);
      });

      await Promise.race([connectPromise, timeoutPromise]);
      log(`Connected in ${Date.now() - start}ms`);

      // Try creating audio source and publishing
      log('Creating AudioSource...');
      const audioSource = new AudioSource(48000, 2);
      const audioTrack = LocalAudioTrack.createAudioTrack('test', audioSource);
      log('AudioSource + Track created');

      log('Publishing track...');
      const opts = new TrackPublishOptions();
      opts.source = TrackSource.SOURCE_MICROPHONE;
      await room.localParticipant.publishTrack(audioTrack, opts);
      log('Track published!');

      // Send a few silent frames
      log('Sending 10 silent frames...');
      for (let i = 0; i < 10; i++) {
        const silence = new Int16Array(960 * 2);
        const frame = new AudioFrame(silence, 48000, 2, 960);
        await audioSource.captureFrame(frame);
      }
      log('Frames sent!');

      // Disconnect
      await room.disconnect();
      log('Disconnected OK');

      return { ok: true, logs };
    } catch (err) {
      log(`FAILED: ${err.message}`);
      try { await room.disconnect(); } catch {}
      return reply.code(500).send({ ok: false, error: err.message, logs });
    }
  });
}

module.exports = healthRoutes;
