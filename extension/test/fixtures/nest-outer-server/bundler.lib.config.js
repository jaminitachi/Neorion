const path = require('path');

module.exports = {
  entry: './src/index.ts',
  mode: 'production',
  target: 'node',
  output: { filename: 'bundle.js', path: path.resolve(__dirname, 'dist'), library: { type: 'commonjs2' } },
};
