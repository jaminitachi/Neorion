export function stamp(request: unknown, reply: unknown, done: () => void) { done(); }
export function audit(request: unknown, reply: unknown, done: () => void) { done(); }
export function trace(request: unknown, reply: unknown, done: () => void) { done(); }
export class AuthGuard { canActivate() { return true; } }
export class AdminGuard { canActivate() { return true; } }
export class TimingInterceptor { intercept(context: unknown, next: { handle(): unknown }) { return next.handle(); } }
export class TrimPipe { transform(value: unknown) { return value; } }
