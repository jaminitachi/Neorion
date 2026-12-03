export function requestLogger(req: unknown, res: unknown, next: () => void) {
  next();
}
