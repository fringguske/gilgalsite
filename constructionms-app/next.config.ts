import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  // This project is an API-only Next.js app: every route lives under src/app/api.
  poweredByHeader: false,
  reactStrictMode: true,
  serverExternalPackages: ['postgres', 'bcryptjs', 'nodemailer', 'web-push'],
  async headers() {
    return [
      {
        // The service worker must always be fetched fresh so fixes reach every device on its next visit.
        source: '/sw.js',
        headers: [
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Service-Worker-Allowed', value: '/' },
        ],
      },
      {
        source: '/api/:path*',
        headers: [
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
        ],
      },
    ]
  },
}

export default nextConfig
