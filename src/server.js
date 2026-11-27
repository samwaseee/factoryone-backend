require('dotenv').config();

const app = require('./app');
const { pool } = require('./db/pool');

const port = Number(process.env.PORT) || 3000;
const server = app.listen(port, () => {
  console.log(`FactoryOne API listening on port ${port}`);
});

function shutdown(signal) {
  console.log(`${signal} received; shutting down`);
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

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
