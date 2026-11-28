const fs = require('node:fs');
const path = require('node:path');

module.exports = Object.fromEntries(
  fs.readdirSync(__dirname)
    .filter((file) => file.endsWith('.handler.js'))
    .map((file) => [file.slice(0, -'.handler.js'.length), require(path.join(__dirname, file))]),
);
