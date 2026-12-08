const crypto = require('crypto');
const config = require('../config');

/**
 * Fastify preHandler hook to validate inter-service authentication.
 * Expects: Authorization: Bearer <SERVICE_SECRET>
 */
async function validateServiceAuth(request, reply) {
  const authHeader = Buffer.from(request.headers.authorization || '');
  const expected = Buffer.from(`Bearer ${config.serviceSecret}`);
  // An unset SERVICE_SECRET must not let "Bearer " through
  if (!config.serviceSecret || authHeader.length !== expected.length || !crypto.timingSafeEqual(authHeader, expected)) {
    return reply.code(401).send({ ok: false, error: 'Unauthorized' });
  }
}

module.exports = { validateServiceAuth };
