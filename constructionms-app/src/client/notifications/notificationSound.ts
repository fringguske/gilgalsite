/**
 * Optional in-app sound for notices that arrive while Gilgal Site is open and in front. It cannot play when
 * the app or browser is closed; then the phone's own notification sound and settings apply.
 *
 * Off until the person turns it on (a button press, which also satisfies the browser's autoplay rule).
 * Only one open tab plays it, and never on top of a system notification for the same notice.
 */

export interface SoundSettings { enabled: boolean; volume: number }

const SettingsKey = 'gs-notification-sound'
const LastPlayedKey = 'gs-notification-sound-last'
const DefaultSettings: SoundSettings = { enabled: false, volume: 0.6 }

export function readSoundSettings(): SoundSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(SettingsKey) ?? 'null') as Partial<SoundSettings> | null
    if (!raw || typeof raw !== 'object') return DefaultSettings
    const volume = typeof raw.volume === 'number' && raw.volume >= 0 && raw.volume <= 1 ? raw.volume : DefaultSettings.volume
    return { enabled: raw.enabled === true, volume }
  } catch {
    return DefaultSettings
  }
}

export function saveSoundSettings(settings: SoundSettings): void {
  try { localStorage.setItem(SettingsKey, JSON.stringify(settings)) } catch { /* private mode */ }
}

let context: AudioContext | null = null

function audioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  context ??= new Ctor()
  return context
}

/** Browsers start audio suspended; the first tap or key press on the page wakes it if sound is on. */
export function unlockAudioOnFirstGesture(): () => void {
  const unlock = () => {
    if (!readSoundSettings().enabled) return
    const ctx = audioContext()
    if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => undefined)
  }
  window.addEventListener('pointerdown', unlock, { passive: true })
  window.addEventListener('keydown', unlock)
  return () => {
    window.removeEventListener('pointerdown', unlock)
    window.removeEventListener('keydown', unlock)
  }
}

type Tone = { frequency: number; start: number; length: number; type: OscillatorType }

/** A soft two-note chime for normal notices, three firmer notes for urgent ones. */
function tonesFor(urgent: boolean): Tone[] {
  return urgent
    ? [
      { frequency: 880, start: 0, length: 0.16, type: 'triangle' },
      { frequency: 880, start: 0.22, length: 0.16, type: 'triangle' },
      { frequency: 1175, start: 0.44, length: 0.3, type: 'triangle' },
    ]
    : [
      { frequency: 659, start: 0, length: 0.14, type: 'sine' },
      { frequency: 988, start: 0.13, length: 0.26, type: 'sine' },
    ]
}

function play(urgent: boolean, volume: number): boolean {
  const ctx = audioContext()
  if (!ctx || ctx.state !== 'running') return false
  const now = ctx.currentTime + 0.02
  for (const tone of tonesFor(urgent)) {
    const oscillator = ctx.createOscillator()
    const gain = ctx.createGain()
    oscillator.type = tone.type
    oscillator.frequency.value = tone.frequency
    const peak = Math.max(0.0001, Math.min(1, volume) * 0.35)
    gain.gain.setValueAtTime(0.0001, now + tone.start)
    gain.gain.exponentialRampToValueAtTime(peak, now + tone.start + 0.015)
    gain.gain.exponentialRampToValueAtTime(0.0001, now + tone.start + tone.length)
    oscillator.connect(gain).connect(ctx.destination)
    oscillator.start(now + tone.start)
    oscillator.stop(now + tone.start + tone.length + 0.05)
  }
  return true
}

/** For the settings page: always plays (the press itself unlocks audio). */
export async function previewSound(urgent: boolean, volume: number): Promise<void> {
  const ctx = audioContext()
  if (!ctx) return
  if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined)
  play(urgent, volume)
}

/** True once per notice across all open tabs (each tab checks and claims the same key). */
function claim(notificationId: number | null): boolean {
  if (notificationId === null) return true
  try {
    const last = JSON.parse(localStorage.getItem(LastPlayedKey) ?? '[]') as unknown
    const recent = Array.isArray(last) ? last.filter((item): item is number => typeof item === 'number').slice(-30) : []
    if (recent.includes(notificationId)) return false
    localStorage.setItem(LastPlayedKey, JSON.stringify([...recent, notificationId]))
    return true
  } catch {
    return true
  }
}

/**
 * Plays the notice sound if the person turned it on, this tab is in front, no system notification already
 * sounded for it, and no other tab played it.
 */
export function playNotificationSound(priority: string, notificationId: number | null, options: { systemShown?: boolean } = {}): boolean {
  if (options.systemShown) return false
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return false
  const settings = readSoundSettings()
  if (!settings.enabled || settings.volume <= 0) return false
  if (!claim(notificationId)) return false
  return play(priority === 'Urgent', settings.volume)
}
