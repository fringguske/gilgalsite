import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import '@/client/index.css'

export const metadata: Metadata = {
  applicationName: 'Gilgal Site',
  icons: {
    icon: [
      { url: '/favicon.svg', type: 'image/svg+xml' },
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
    ],
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
  // Opens full screen from the iPhone Home Screen, which iOS requires before it allows web push.
  appleWebApp: { capable: true, title: 'Gilgal Site', statusBarStyle: 'default' },
  formatDetection: { telephone: false },
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#172321',
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div id="root">{children}</div>
      </body>
    </html>
  )
}
