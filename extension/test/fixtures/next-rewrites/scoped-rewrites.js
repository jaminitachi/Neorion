const hostMatcher = { source: '/conditional', has: [{ type: 'host', value: 'example.test' }] };

module.exports = {
  async rewrites() {
    let afterFiles = [
      { source: '/proxy', destination: '/api/five' },
      { source: '/remote-template/:path*', destination: `${process.env.API_ORIGIN}/:path*` },
      { source: '/remote-concat/:path*', destination: process.env.API_ORIGIN + '/:path*' },
      { source: '/remote-absolute', destination: 'https://example.test/api/two' },
      { source: '/api/regex', destination: lookupDestination() }
    ];
    if (!afterFiles.length) throw new Error('expected rewrites');
    return {
      beforeFiles: [
        { source: '/legacy', destination: '/target' },
        ...(process.env.FLAG ? [
          { ...hostMatcher, destination: '/api/guarded' },
          { source: '/maybe-item/:id', destination: '/api/items/:id' },
          { source: lookupSource(), destination: '/target' }
        ] : [])
      ],
      afterFiles
    };
  }
};
