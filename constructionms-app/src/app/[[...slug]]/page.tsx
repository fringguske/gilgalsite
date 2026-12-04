import type { Metadata } from 'next'
import ClientApp from '@/client/ClientApp'

const siteName = 'Gilgal Site'
const siteUrl = 'https://gilgalsite.vercel.app/'
const title = `${siteName} – Construction Management System`
const description = 'Construction management for projects, procurement, inventory and finance.'

type AppPageProps = { params: Promise<{ slug?: string[] }> }

export async function generateMetadata({ params }: AppPageProps): Promise<Metadata> {
  const { slug } = await params
  if (slug?.length) return { title, robots: { index: false, follow: false } }

  return {
    title,
    description,
    alternates: { canonical: siteUrl },
    robots: { index: true, follow: true },
    openGraph: { type: 'website', siteName, url: siteUrl, title, description },
  }
}

const websiteData = {
  '@context': 'https://schema.org',
  '@type': 'WebSite',
  name: siteName,
  alternateName: 'Gilgalsite',
  url: siteUrl,
}

/** Every non-API URL renders the client-side app, which routes with react-router (the old SPA fallback rewrite). */
export default async function Page({ params }: AppPageProps) {
  const { slug } = await params

  return (
    <>
      {!slug?.length && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(websiteData).replace(/</g, '\\u003c') }}
        />
      )}
      <ClientApp />
    </>
  )
}
