const path = require('path');

module.exports = {
  entry: './src/run/prod.ts',
  mode: 'production',
  target: 'node',
  output: { filename: 'main.js', path: path.resolve(__dirname, 'docker') },
  resolve: { extensions: ['.ts', '.js'], alias: { '~': path.resolve(__dirname, 'src') } },
};
