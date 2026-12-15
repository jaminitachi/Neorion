import compression from 'compression';

export const staticOptions = { maxAge: '1d', etag: true };

export function staticCompression() {
  return compression({ threshold: 1024 });
}
