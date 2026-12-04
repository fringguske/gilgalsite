'use client'

import dynamic from 'next/dynamic'
import { usePathname } from 'next/navigation'
import { StrictMode } from 'react'
import PublicLandingView from './PublicLandingView'

// BrowserRouter runs in the browser. Render the public homepage while its bundle loads.
const App = dynamic(() => import('./LiveApp'), {
  ssr: false,
  loading: function AppLoading() {
    const pathname = usePathname()
    return pathname === '/' ? <PublicLandingView /> : null
  },
})

export default function ClientApp() {
  return (
    <StrictMode>
      <App />
    </StrictMode>
  )
}
