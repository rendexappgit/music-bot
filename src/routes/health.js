const { getActiveBotChannels } = require('../services/musicBot');

async function healthRoutes(fastify) {
  fastify.get('/health', async () => {
    return {
      ok: true,
      activeBots: getActiveBotChannels().length,
      uptime: process.uptime(),
    };
  });
}

module.exports = healthRoutes;
