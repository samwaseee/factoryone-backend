require('dotenv').config();

const readline = require('node:readline');
const bcrypt = require('bcrypt');
const { pool } = require('../src/db/pool');

function databaseTarget() {
  try {
    const target = new URL(process.env.DATABASE_URL);
    return `${target.hostname}/${decodeURIComponent(target.pathname.slice(1))}`;
  } catch {
    throw new Error('DATABASE_URL is missing or invalid.');
  }
}

function readHidden(prompt) {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    return Promise.reject(new Error('A terminal is required for hidden password input.'));
  }

  return new Promise((resolve, reject) => {
    readline.emitKeypressEvents(process.stdin);
    process.stdout.write(prompt);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    let value = '';

    function cleanup() {
      process.stdin.off('keypress', onKeypress);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write('\n');
    }

    function onKeypress(character, key = {}) {
      if (key.ctrl && key.name === 'c') {
        cleanup();
        reject(new Error('Password entry cancelled.'));
      } else if (key.name === 'return' || key.name === 'enter') {
        cleanup();
        resolve(value);
      } else if (key.name === 'backspace' || key.name === 'delete') {
        value = value.slice(0, -1);
      } else if (!key.ctrl && !key.meta && character) {
        value += character;
      }
    }

    process.stdin.on('keypress', onKeypress);
  });
}

function readConfirmation(prompt) {
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => terminal.question(prompt, (answer) => {
    terminal.close();
    resolve(answer);
  }));
}

async function main() {
  const [email, ...extraArgs] = process.argv.slice(2);
  if (!email || extraArgs.length || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Usage: npm run set-password -- <email>');
  }

  console.log(`Target database: ${databaseTarget()}`);
  const confirmation = await readConfirmation('Type yes to continue: ');
  if (confirmation !== 'yes') throw new Error('Database change was not confirmed.');

  const password = await readHidden('New password: ');
  const repeatedPassword = await readHidden('Repeat new password: ');
  if (password.length < 12) throw new Error('Password must be at least 12 characters.');
  if (password !== repeatedPassword) throw new Error('Passwords do not match.');

  const passwordHash = await bcrypt.hash(password, 12);
  const result = await pool.query(
    'UPDATE users SET password_hash = $2 WHERE email = $1 RETURNING id',
    [email.toLowerCase(), passwordHash],
  );
  if (!result.rowCount) throw new Error('No existing user found for that email.');
  console.log('Password updated for the existing user.');
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
