module.exports = {
  i18n: { locales: ['en', 'fr'], defaultLocale: 'en' },
  async rewrites() {
    const beforeFiles = [
      { source: '/first', destination: '/second' },
      { source: '/second', destination: '/api/five' }
    ];
    if (process.env.HOST) beforeFiles.push({
      source: '/guarded', destination: '/api/guarded', has: [{ type: 'host', value: process.env.HOST }]
    });
    return {
      beforeFiles,
      afterFiles: [
        { source: '/proxy', destination: '/api/five' },
        { source: '/paths/:path*', destination: '/api/paths/:path*' },
        { source: '/item/:id', destination: '/api/items/:id?from=rewrite' },
        { source: '/regex/:id(\\d+)', destination: '/api/regex' },
        { source: '/landing', destination: '/target' },
        { source: '/remote', destination: 'https://elsewhere.invalid/api/two' },
        { source: '/conditional', destination: '/api/guarded', missing: [{ type: 'header', key: 'x-skip' }] },
        { source: '/target', destination: '/api/two' }
      ],
      fallback: [
        { source: '/api/items/:id', destination: '/api/two' },
        { source: '/last', destination: '/api/five' }
      ]
    };
  }
};
