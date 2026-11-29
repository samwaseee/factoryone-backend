require('dotenv').config();

const app = require('./app');
const { pool } = require('./db/pool');

function validateEnvironment() {
  const missing = ['DATABASE_URL', 'JWT_SECRET'].filter((name) => !process.env[name]?.trim());
  if (missing.length) throw new Error(`Missing required environment variable(s): ${missing.join(', ')}`);
  if (process.env.NODE_ENV === 'production' && process.env.JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters when NODE_ENV=production');
  }
}

try {
  validateEnvironment();
} catch (error) {
  console.error(`Startup configuration error: ${error.message}`);
  process.exit(1);
}

const port = Number(process.env.PORT) || 3000;
const server = app.listen(port, '0.0.0.0', () => {
  console.log(`FactoryOne API listening on port ${port}`);
});

function shutdown(signal) {
  console.log(`${signal} received; shutting down`);
  process.removeListener('SIGINT', onSigint);
  process.removeListener('SIGTERM', onSigterm);
  server.close((serverError) => {
    if (serverError) {
      console.error('HTTP server shutdown failed:', serverError);
      process.exitCode = 1;
    }

    pool.end().catch((poolError) => {
      console.error('Database pool shutdown failed:', poolError);
      process.exitCode = 1;
    });
  });
}

const onSigint = () => shutdown('SIGINT');
const onSigterm = () => shutdown('SIGTERM');
process.on('SIGINT', onSigint);
process.on('SIGTERM', onSigterm);
