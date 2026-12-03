import { createRemoteJWKSet, jwtVerify } from 'jose'

export const runtime = 'nodejs'
export const maxDuration = 45

const githubIssuer = 'https://token.actions.githubusercontent.com'
const githubKeys = createRemoteJWKSet(new URL(`${githubIssuer}/.well-known/jwks`))
const workflowRef = 'fringguske/gilgalsite/.github/workflows/whatsapp-deployment-test.yml@refs/heads/main'
const message = 'Hello! This is a test message from the Gilgal Construction System. No action is needed.\n\n'
  + 'Open the app at https://gilgalsite.vercel.app'

async function authorized(request: Request, deploymentSha: string): Promise<boolean> {
  const authorization = request.headers.get('authorization')
  if (!authorization?.startsWith('Bearer ')) return false

  try {
    const { payload } = await jwtVerify(authorization.slice('Bearer '.length), githubKeys, {
      issuer: githubIssuer,
      audience: 'gilgal-whatsapp-deployment-test',
      algorithms: ['RS256'],
      requiredClaims: ['exp'],
    })
    return payload.repository_id === '1402984338'
      && payload.workflow_ref === workflowRef
      && payload.event_name === 'push'
      && payload.run_attempt === '1'
      && payload.sha === deploymentSha
  } catch {
    return false
  }
}

export async function POST(request: Request): Promise<Response> {
  const deploymentSha = process.env.VERCEL_GIT_COMMIT_SHA
  if (process.env.VERCEL_ENV !== 'production' || !deploymentSha) {
    return new Response(null, { status: 404 })
  }
  if (!await authorized(request, deploymentSha)) {
    return new Response(null, { status: 401 })
  }

  const apiKey = process.env.FLARESEND_API_KEY?.trim()
  const configuredRecipients = process.env.FLARESEND_TEST_RECIPIENTS?.trim()
  if (!apiKey || !configuredRecipients) {
    return Response.json({ error: 'The WhatsApp deployment test is missing Vercel configuration.' }, { status: 503 })
  }

  const recipients = [...new Set(configuredRecipients.split(',').map(phone => phone.trim().replace(/^\+/, '')))]
  if (recipients.some(phone => !/^[1-9]\d{6,14}$/.test(phone))) {
    return Response.json({ error: 'The test recipient list contains an invalid WhatsApp number.' }, { status: 422 })
  }

  try {
    const response = await fetch('https://api.flaresend.com/send-message', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipients, type: 'text', text: message }),
      redirect: 'error',
      signal: AbortSignal.timeout(25_000),
    })
    if (!response.ok) {
      return Response.json({ error: 'Flaresend rejected the test send.', providerStatus: response.status }, { status: 502 })
    }

    const result: { success?: boolean; successful_recipients?: unknown } | null = await response.json()
    const accepted = Array.isArray(result?.successful_recipients) ? result.successful_recipients.length : 0
    const status = result?.success === true && accepted === recipients.length ? 200 : 502
    return Response.json({ requested: recipients.length, accepted }, { status })
  } catch {
    return Response.json({ error: 'The result of the Flaresend test send could not be confirmed.' }, { status: 502 })
  }
}
