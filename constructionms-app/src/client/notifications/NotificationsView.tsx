import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { ApiError, notificationsApi } from '../api/client'
import type { AppNotification, CurrentUser, NotificationPreferences, PushConfig, PushDevice } from '../api/types'
import { categoryLabel, formatNoticeTime, noticeDestination, priorityLabel } from './notificationLabels'
import {
  PushPermissionError,
  currentSubscription,
  disablePush,
  enablePush,
  endpointHashPrefix,
  notificationPermission,
  pushSupport,
} from './pushClient'
import { previewSound, readSoundSettings, saveSoundSettings, type SoundSettings } from './notificationSound'
import { installPromptAvailable, promptInstall, subscribeToInstallPrompt } from './installPrompt'
import './notifications.css'

type Filter = 'all' | 'unread' | 'action'

function message(cause: unknown): string {
  if (cause instanceof PushPermissionError) return cause.message
  return cause instanceof ApiError || cause instanceof Error ? cause.message : 'Something went wrong. Try again.'
}

const skipReasons: Record<string, string> = {
  CategoryOff: 'Not sent to your devices: that category is turned off',
  Batched: 'Not sent to your devices: too many at once',
  TaskDone: 'Not sent: it was already done',
  Stale: 'Not sent: too late to be useful',
  DeviceOff: 'Not sent: the device was removed',
  DeviceReassigned: 'Not sent: the device now belongs to someone else',
  RecipientInactive: 'Not sent: the account is not active',
  AttemptsUsed: 'Could not be sent to your devices',
}

/** What happened to the phone notification for this notice. */
function DeliveryLine({ item }: { item: AppNotification }) {
  let text: string | null = null
  switch (item.pushStatus) {
    case 'Delivered': text = `Reached your device${item.pushDeliveredAt ? ` ${formatNoticeTime(item.pushDeliveredAt)}` : ''}`; break
    case 'Sent': text = 'Sent, waiting for your device to confirm'; break
    case 'Sending': text = 'Sending to your device'; break
    case 'Unconfirmed': text = 'Sent several times, but your device did not confirm it'; break
    case 'Failed': text = 'Could not be sent to your device'; break
    case 'Skipped': text = skipReasons[item.pushSkipReason ?? ''] ?? 'Not sent to your devices'; break
    default: text = null
  }
  if (!text) return null
  return <small className={`notice-delivery ${(item.pushStatus ?? '').toLowerCase()}`}>{text}</small>
}

function NoticeState({ item }: { item: AppNotification }) {
  if (item.isResolved) return <em className="notice-state done">Done</em>
  if (item.isActionRequired) return <em className={`notice-state ${item.priority === 'Urgent' ? 'urgent' : 'action'}`}>{priorityLabel(item)}</em>
  return <em className="notice-state info">{priorityLabel(item)}</em>
}

function NotificationHistory({ currentUser }: { currentUser: CurrentUser }) {
  const navigate = useNavigate()
  const [filter, setFilter] = useState<Filter>('all')
  const [items, setItems] = useState<AppNotification[]>([])
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (nextPage: number, signal?: AbortSignal) => {
    setLoading(true)
    try {
      const result = await notificationsApi.list(signal, {
        page: nextPage,
        pageSize: 25,
        includeResolved: filter !== 'action',
        unreadOnly: filter === 'unread',
        actionOnly: filter === 'action',
      })
      setItems(current => nextPage === 1 ? result.items : [...current, ...result.items])
      setTotal(result.totalCount)
      setPage(nextPage)
      setError(null)
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === 'AbortError')) setError(message(cause))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [filter])

  useEffect(() => {
    const controller = new AbortController()
    void load(1, controller.signal)
    return () => controller.abort()
  }, [load])

  async function open(item: AppNotification) {
    try { await notificationsApi.opened(item.id, 'Page') } catch { /* the page still opens */ }
    navigate(noticeDestination(item, currentUser.role))
  }

  async function markRead(item: AppNotification) {
    try {
      await notificationsApi.markRead(item.id)
      setItems(current => current.map(entry => entry.id === item.id ? { ...entry, isRead: true, readAt: new Date().toISOString() } : entry))
    } catch (cause) { setError(message(cause)) }
  }

  async function markAllRead() {
    try {
      await notificationsApi.markAllRead()
      setItems(current => current.map(entry => ({ ...entry, isRead: true, readAt: entry.readAt ?? new Date().toISOString() })))
    } catch (cause) { setError(message(cause)) }
  }

  return <section className="notices-panel" aria-labelledby="notices-history-title">
    <header>
      <h2 id="notices-history-title">History</h2>
      <div className="notices-filters" role="tablist" aria-label="Show">
        {([['all', 'All'], ['unread', 'Unread'], ['action', 'Needs action']] as const).map(([value, label]) =>
          <button key={value} role="tab" aria-selected={filter === value} className={filter === value ? 'active' : ''} onClick={() => setFilter(value)}>{label}</button>)}
      </div>
      <button className="notices-link" onClick={() => void markAllRead()}>Mark all read</button>
    </header>
    {error && <p className="notices-error" role="alert">{error}</p>}
    {!loading && items.length === 0 && !error && <p className="notices-empty">Nothing here.</p>}
    <ul className="notices-list">
      {items.map(item => <li key={item.id} className={`${item.isRead ? '' : 'unread'} ${item.isResolved ? 'resolved' : ''}`}>
        <div className="notice-head">
          <NoticeState item={item}/>
          <span>{categoryLabel(item.category)}{item.projectName ? ` · ${item.projectName}` : ''}</span>
          <time dateTime={item.createdAt}>{formatNoticeTime(item.createdAt)}</time>
        </div>
        <strong>{item.title}</strong>
        <p>{item.message}</p>
        <DeliveryLine item={item}/>
        <div className="notice-actions">
          <button onClick={() => void open(item)}>{item.isResolved ? 'View' : item.isActionRequired ? 'Open task' : 'Open'}</button>
          {!item.isRead && <button className="notices-link" onClick={() => void markRead(item)}>Mark read</button>}
        </div>
      </li>)}
    </ul>
    {loading && <p className="notices-empty">Loading…</p>}
    {!loading && items.length < total && <button className="notices-more" onClick={() => void load(page + 1)}>Show more</button>}
  </section>
}

function InstallButton({ standalone }: { standalone: boolean }) {
  const [canInstall, setCanInstall] = useState(installPromptAvailable())
  useEffect(() => subscribeToInstallPrompt(setCanInstall), [])
  if (standalone) return <p className="notices-note">Gilgal Site is installed on this device.</p>
  if (!canInstall) return null
  return <div className="notices-install"><button onClick={() => void promptInstall()}>Install Gilgal Site</button></div>
}

function NotificationSettings({ currentUser }: { currentUser: CurrentUser }) {
  const support = useMemo(() => pushSupport(), [])
  const [config, setConfig] = useState<PushConfig | null>(null)
  const [devices, setDevices] = useState<PushDevice[]>([])
  const [thisDeviceHash, setThisDeviceHash] = useState<string | null>(null)
  const [permission, setPermission] = useState(notificationPermission())
  const [preferences, setPreferences] = useState<NotificationPreferences | null>(null)
  const [sound, setSound] = useState<SoundSettings>(() => readSoundSettings())
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [nextConfig, nextDevices, nextPreferences, subscription] = await Promise.all([
        notificationsApi.pushConfig(),
        notificationsApi.devices(),
        notificationsApi.preferences(),
        currentSubscription(),
      ])
      setConfig(nextConfig)
      setDevices(nextDevices)
      setPreferences(nextPreferences)
      setThisDeviceHash(subscription ? await endpointHashPrefix(subscription.endpoint) : null)
      setPermission(notificationPermission())
    } catch (cause) { setError(message(cause)) }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  const thisDevice = devices.find(device => device.endpointHash === thisDeviceHash) ?? null

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label); setError(null); setNote(null)
    try { await action() } catch (cause) { setError(message(cause)) } finally { setBusy(null); await refresh() }
  }

  const turnOn = () => run('on', async () => {
    if (!config?.publicKey) throw new Error('Phone notifications are not switched on for this site yet.')
    await enablePush(config.publicKey, currentUser.id)
    setNote('Notifications are on for this device.')
  })
  const turnOff = () => run('off', async () => { await disablePush(); setNote('Notifications are off for this device.') })
  const sendTest = () => run('test', async () => {
    const result = await notificationsApi.sendTest()
    if (result.devices === 0) setNote('Test saved in the bell. No device has notifications turned on yet.')
    else if (result.delivery.accepted > 0) setNote(`Test sent to ${result.delivery.accepted} device${result.delivery.accepted === 1 ? '' : 's'}. It should appear in a few seconds; the history shows when each device confirms it.`)
    else if (result.delivery.expired > 0) setNote('A device no longer accepts notifications and was removed. Turn notifications on again on that device.')
    else setNote('The test could not be sent right now. It will be tried again automatically.')
  })
  const removeDevice = (device: PushDevice) => run(`remove-${device.id}`, async () => {
    if (device.endpointHash === thisDeviceHash) await disablePush()
    else await notificationsApi.removeDevice(device.id)
  })
  const toggleCategory = (category: string, enabled: boolean) => run(`cat-${category}`, async () => {
    const disabled = new Set(preferences?.disabledCategories ?? [])
    if (enabled) disabled.delete(category); else disabled.add(category)
    setPreferences(await notificationsApi.setPreferences([...disabled]))
  })
  function changeSound(next: SoundSettings) {
    setSound(next)
    saveSoundSettings(next)
  }

  let status: string
  if (support.state === 'ios-home-screen') status = 'On iPhone and iPad, add Gilgal Site to your Home Screen first, then open it from there to turn notifications on.'
  else if (support.state === 'insecure') status = 'Notifications need a secure (https) connection.'
  else if (support.state === 'unsupported') status = 'This browser cannot show notifications. You will still see everything in the bell.'
  else if (config && !config.enabled) status = config.message ?? 'Phone notifications are not switched on for this site yet.'
  else if (permission === 'denied') status = 'Notifications are blocked for this site in the browser or phone settings. Allow them there to turn them on.'
  else if (thisDevice) status = 'On for this device.'
  else status = 'Off for this device.'

  const canEnable = support.state === 'supported' && Boolean(config?.enabled) && permission !== 'denied' && !thisDevice

  return <section className="notices-panel" aria-labelledby="notices-settings-title">
    <header><h2 id="notices-settings-title">Settings</h2></header>
    {error && <p className="notices-error" role="alert">{error}</p>}
    {note && <p className="notices-ok" role="status">{note}</p>}

    <div className="notices-block">
      <h3>This device</h3>
      <p className="notices-status"><b className={thisDevice ? 'on' : 'off'}/>{status}</p>
      <div className="notices-buttons">
        {canEnable && <button className="primary" disabled={busy !== null} onClick={() => void turnOn()}>{busy === 'on' ? 'Turning on…' : 'Turn on notifications'}</button>}
        {thisDevice && <button disabled={busy !== null} onClick={() => void turnOff()}>{busy === 'off' ? 'Turning off…' : 'Turn off on this device'}</button>}
        <button disabled={busy !== null} onClick={() => void sendTest()}>{busy === 'test' ? 'Sending…' : 'Send test notification'}</button>
      </div>
      <InstallButton standalone={support.standalone}/>
    </div>

    <div className="notices-block">
      <h3>Devices with notifications on</h3>
      {devices.length === 0 ? <p className="notices-note">None yet.</p> : <ul className="notices-devices">
        {devices.map(device => <li key={device.id}>
          <div><strong>{device.deviceLabel}{device.endpointHash === thisDeviceHash ? ' (this device)' : ''}</strong>
            <small>Added {formatNoticeTime(device.createdAt)}{device.lastReceiptAt ? ` · last confirmed ${formatNoticeTime(device.lastReceiptAt)}` : device.lastSuccessAt ? ` · last sent ${formatNoticeTime(device.lastSuccessAt)}` : ''}</small></div>
          <button disabled={busy !== null} onClick={() => void removeDevice(device)}>Remove</button>
        </li>)}
      </ul>}
    </div>

    <div className="notices-block">
      <h3>What to send to my devices</h3>
      <ul className="notices-categories">
        <li><label><input type="checkbox" checked disabled/> Account and security <small>(always on)</small></label></li>
        {(preferences?.availableCategories ?? []).map(category => <li key={category}><label>
          <input type="checkbox" disabled={busy !== null} checked={!preferences?.disabledCategories.includes(category)} onChange={event => void toggleCategory(category, event.currentTarget.checked)}/>
          {' '}{categoryLabel(category)}</label></li>)}
      </ul>
    </div>

    <div className="notices-block">
      <h3>Sound while the app is open</h3>
      <label className="notices-toggle"><input type="checkbox" checked={sound.enabled} onChange={event => {
        const next = { ...sound, enabled: event.currentTarget.checked }
        changeSound(next)
        if (next.enabled) void previewSound(false, next.volume)
      }}/> Play a sound for new notices</label>
      <label className="notices-volume"><span>Volume</span>
        <input type="range" min={0} max={1} step={0.05} value={sound.volume} disabled={!sound.enabled} onChange={event => changeSound({ ...sound, volume: Number(event.currentTarget.value) })}/>
      </label>
      <div className="notices-buttons">
        <button disabled={!sound.enabled} onClick={() => void previewSound(false, sound.volume)}>Play normal</button>
        <button disabled={!sound.enabled} onClick={() => void previewSound(true, sound.volume)}>Play urgent</button>
      </div>
    </div>
  </section>
}

export function NotificationsView({ currentUser }: { currentUser: CurrentUser }) {
  return <div className="notices-page">
    <header className="notices-title"><h1>Notifications</h1><p>Your notices, and how they reach your devices.</p></header>
    <div className="notices-grid">
      <NotificationHistory currentUser={currentUser}/>
      <NotificationSettings currentUser={currentUser}/>
    </div>
  </div>
}
