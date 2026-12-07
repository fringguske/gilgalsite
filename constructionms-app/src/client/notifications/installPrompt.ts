/** Keeps the browser's "install this app" offer (Chrome, Edge, Android) so the settings page can show a button. */

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let deferred: InstallPromptEvent | null = null
const listeners = new Set<(available: boolean) => void>()

function notify() {
  for (const listener of listeners) listener(deferred !== null)
}

export function captureInstallPrompt(): void {
  if (typeof window === 'undefined') return
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault()
    deferred = event as InstallPromptEvent
    notify()
  })
  window.addEventListener('appinstalled', () => {
    deferred = null
    notify()
  })
}

export function installPromptAvailable(): boolean {
  return deferred !== null
}

export function subscribeToInstallPrompt(listener: (available: boolean) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export async function promptInstall(): Promise<void> {
  const event = deferred
  if (!event) return
  deferred = null
  notify()
  await event.prompt()
  await event.userChoice.catch(() => undefined)
}
