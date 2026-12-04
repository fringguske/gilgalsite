import { ImageResponse } from 'next/og'

export const dynamic = 'force-static'

export function GET() {
  return new ImageResponse(
    <div style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      width: '100%',
      height: '100%',
      padding: '72px',
      background: '#172321',
      color: '#f1f5f0',
    }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        <div style={{ fontSize: 92, fontWeight: 700, letterSpacing: -5 }}>Gilgal Site</div>
        <div style={{ fontSize: 33, color: '#d1dfd6' }}>Construction management for site teams</div>
        <div style={{ marginTop: 48, fontSize: 25, color: '#e4a777' }}>gilgalsite.vercel.app</div>
      </div>
      <div style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        alignItems: 'center',
        width: 280,
        height: 280,
        borderRadius: 36,
        background: '#213b34',
        border: '2px solid #466158',
      }}>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 13, height: 128 }}>
          <div style={{ width: 31, height: 58, background: '#e7ece7', borderRadius: 4 }} />
          <div style={{ width: 31, height: 91, background: '#e7ece7', borderRadius: 4 }} />
          <div style={{ width: 31, height: 128, background: '#e4a777', borderRadius: 4 }} />
        </div>
        <div style={{ width: 144, height: 6, marginTop: 15, background: '#e4a777', borderRadius: 3 }} />
      </div>
    </div>,
    { width: 1200, height: 630 },
  )
}
