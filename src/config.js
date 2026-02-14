require('dotenv').config();

module.exports = {
  server: {
    port: parseInt(process.env.PORT, 10) || 3003,
    host: process.env.HOST || '0.0.0.0',
  },
  serviceSecret: process.env.SERVICE_SECRET || '',
};
