const path = require('path');

module.exports = {
  entry: process.env.ENTRYPOINT,
  mode: 'development',
  target: 'node',
  output: { filename: 'dev.js', path: path.resolve(__dirname, 'build') },
};
