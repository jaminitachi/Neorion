export function getBasePath(): string {
  return process.env.BASE_PATH ?? '/';
}

export function stripPrefixMiddleware() {
  const prefix = getBasePath();
  return (req: any, _res: any, next: any) => {
    if (prefix !== '/' && req.url.startsWith(prefix)) req.url = req.url.slice(prefix.length) || '/';
    next();
  };
}
