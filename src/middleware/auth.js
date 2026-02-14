const config = require('../config');

/**
 * Fastify preHandler hook to validate inter-service authentication.
 * Expects: Authorization: Bearer <SERVICE_SECRET>
 */
async function validateServiceAuth(request, reply) {
  const authHeader = request.headers.authorization;
  if (!authHeader || authHeader !== `Bearer ${config.serviceSecret}`) {
    return reply.code(401).send({ ok: false, error: 'Unauthorized' });
  }
}

module.exports = { validateServiceAuth };
