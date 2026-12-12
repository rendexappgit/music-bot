const { validateServiceAuth } = require('../middleware/auth');
const { getBot, createBot, removeBot, hasBot } = require('../services/musicBot');

async function botRoutes(fastify) {
  // Apply auth to all routes in this plugin
  fastify.addHook('preHandler', validateServiceAuth);

  // ── POST /bot/join ──
  // Create a bot instance and connect it to a LiveKit room
  fastify.post('/join', async (request, reply) => {
    const { channelId, livekitUrl, token, callbackUrl, e2ee } = request.body || {};
    if (!channelId || !livekitUrl || !token || !callbackUrl) {
      return reply.code(400).send({ ok: false, error: 'Missing required fields: channelId, livekitUrl, token, callbackUrl' });
    }

    try {
      fastify.log.info(`[/bot/join] channelId=${channelId}, livekitUrl=${livekitUrl}, hasToken=${!!token}`);
      const bot = createBot(channelId, livekitUrl, token, callbackUrl, !!e2ee);
      await bot.join();
      return { ok: true, channelId, status: 'joined' };
    } catch (error) {
      fastify.log.error(`[/bot/join] Error for ${channelId}:`, error.message);
      // Clean up bot on join failure
      try { await removeBot(channelId); } catch {}
      return reply.code(500).send({ ok: false, error: error.message, code: 'JOIN_FAILED' });
    }
  });

  // ── POST /bot/play ──
  // Start playing a track. Auto-joins if not already in room.
  // Accepts trackUrl (full URL: YouTube, Bandcamp, direct audio URL)
  fastify.post('/play', async (request, reply) => {
    const { channelId, trackUrl, livekitUrl, token, callbackUrl, httpHeaders, e2ee } = request.body || {};

    if (!channelId || !trackUrl) {
      return reply.code(400).send({ ok: false, error: 'Missing required fields: channelId, trackUrl' });
    }

    fastify.log.info(`[/bot/play] channelId=${channelId}, trackUrl=${trackUrl}, livekitUrl=${livekitUrl}, callbackUrl=${callbackUrl}, hasToken=${!!token}`);

    try {
      let bot = getBot(channelId);

      if (!bot) {
        // First play — need connection info
        if (!livekitUrl || !token || !callbackUrl) {
          return reply.code(400).send({ ok: false, error: 'Bot not joined yet. Provide livekitUrl, token, and callbackUrl.' });
        }
        bot = createBot(channelId, livekitUrl, token, callbackUrl, !!e2ee);
      } else {
        // Update token/callback if provided (token refresh)
        if (token) bot.updateToken(token);
        if (callbackUrl) bot.updateCallbackUrl(callbackUrl);
      }

      await bot.play(trackUrl, httpHeaders || null);
      return { ok: true, channelId, trackUrl: trackUrl, status: 'playing' };
    } catch (error) {
      fastify.log.error(`[/bot/play] Error for ${channelId}:`, error.message);
      // Clean up bot on play failure so next attempt creates fresh instance
      try { await removeBot(channelId); } catch {}
      return reply.code(500).send({ ok: false, error: error.message, code: 'PLAY_FAILED' });
    }
  });

  // ── POST /bot/pause ──
  fastify.post('/pause', async (request, reply) => {
    const { channelId } = request.body || {};
    if (!channelId) return reply.code(400).send({ ok: false, error: 'Missing channelId' });

    const bot = getBot(channelId);
    if (!bot) return reply.code(404).send({ ok: false, error: 'Bot not found for this channel', code: 'BOT_NOT_FOUND' });

    try {
      await bot.pause();
      return { ok: true, channelId, status: 'paused', position: bot.getPosition() };
    } catch (error) {
      fastify.log.error(`[/bot/pause] Error for ${channelId}:`, error.message);
      return reply.code(500).send({ ok: false, error: error.message });
    }
  });

  // ── POST /bot/resume ──
  fastify.post('/resume', async (request, reply) => {
    const { channelId } = request.body || {};
    if (!channelId) return reply.code(400).send({ ok: false, error: 'Missing channelId' });

    const bot = getBot(channelId);
    if (!bot) return reply.code(404).send({ ok: false, error: 'Bot not found for this channel', code: 'BOT_NOT_FOUND' });

    try {
      await bot.resume();
      return { ok: true, channelId, status: 'playing' };
    } catch (error) {
      fastify.log.error(`[/bot/resume] Error for ${channelId}:`, error.message);
      return reply.code(500).send({ ok: false, error: error.message });
    }
  });

  // ── POST /bot/seek ──
  fastify.post('/seek', async (request, reply) => {
    const { channelId, position } = request.body || {};
    if (!channelId || !Number.isFinite(position) || position < 0) return reply.code(400).send({ ok: false, error: 'Missing channelId or position' });

    const bot = getBot(channelId);
    if (!bot) return reply.code(404).send({ ok: false, error: 'Bot not found for this channel', code: 'BOT_NOT_FOUND' });

    try {
      const at = await bot.seek(position);
      return { ok: true, channelId, position: at, status: bot.isPaused ? 'paused' : 'playing' };
    } catch (error) {
      fastify.log.error(`[/bot/seek] Error for ${channelId}:`, error.message);
      return reply.code(500).send({ ok: false, error: error.message });
    }
  });

  // ── POST /bot/stop ──
  // Stop playback but keep bot connected
  fastify.post('/stop', async (request, reply) => {
    const { channelId } = request.body || {};
    if (!channelId) return reply.code(400).send({ ok: false, error: 'Missing channelId' });

    const bot = getBot(channelId);
    if (!bot) return reply.code(404).send({ ok: false, error: 'Bot not found for this channel', code: 'BOT_NOT_FOUND' });

    try {
      await bot.stop();
      return { ok: true, channelId, status: 'stopped' };
    } catch (error) {
      fastify.log.error(`[/bot/stop] Error for ${channelId}:`, error.message);
      return reply.code(500).send({ ok: false, error: error.message });
    }
  });

  // ── POST /bot/leave ──
  // Disconnect from LiveKit room and destroy the bot instance
  fastify.post('/leave', async (request, reply) => {
    const { channelId } = request.body || {};
    if (!channelId) return reply.code(400).send({ ok: false, error: 'Missing channelId' });

    try {
      await removeBot(channelId);
      return { ok: true, channelId, status: 'left' };
    } catch (error) {
      fastify.log.error(`[/bot/leave] Error for ${channelId}:`, error.message);
      return reply.code(500).send({ ok: false, error: error.message });
    }
  });

  // ── POST /bot/e2ee ──
  // A voice E2EE key agreement signal from someone in the bot's room, relayed by the API
  fastify.post('/e2ee', async (request, reply) => {
    const { channelId, from, payload } = request.body || {};
    if (!channelId || typeof from !== 'string' || !payload || typeof payload !== 'object') {
      return reply.code(400).send({ ok: false, error: 'Missing channelId, from or payload' });
    }
    const bot = getBot(channelId);
    if (!bot) return reply.code(404).send({ ok: false, error: 'Bot not found for this channel', code: 'BOT_NOT_FOUND' });
    bot.receiveE2EE(from, payload);
    return { ok: true };
  });

  // ── GET /bot/status/:channelId ──
  // Get current playback status
  fastify.get('/status/:channelId', async (request, reply) => {
    const { channelId } = request.params;

    const bot = getBot(channelId);
    if (!bot) {
      return { ok: true, channelId, active: false };
    }

    return { ok: true, ...bot.getStatus() };
  });
}

module.exports = botRoutes;
