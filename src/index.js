const fastify = require('fastify')({ logger: true });
const config = require('./config');
const botRoutes = require('./routes/bot');
const healthRoutes = require('./routes/health');
const { getActiveBotChannels, removeBot } = require('./services/musicBot');

// Register routes
fastify.register(botRoutes, { prefix: '/bot' });
fastify.register(healthRoutes);

// Graceful shutdown — disconnect all active bots before exiting
async function gracefulShutdown(signal) {
  fastify.log.info(`Received ${signal}, shutting down gracefully...`);

  const channels = getActiveBotChannels();
  fastify.log.info(`Cleaning up ${channels.length} active bot(s)...`);

  await Promise.allSettled(channels.map(channelId => removeBot(channelId)));

  await fastify.close();
  process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Start server
fastify.listen({ port: config.server.port, host: config.server.host }, (err, address) => {
  if (err) {
    fastify.log.error(err);
    process.exit(1);
  }
  fastify.log.info(`Music Bot service listening on ${address}`);
});
