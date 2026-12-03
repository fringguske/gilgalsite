import { useEffect, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router'
import {
  ApiError,
  accessRequestsApi,
  authApi,
  projectsApi,
  rolesApi,
  usersApi,
  type AccessRequest,
  type AssignedProject,
  type CurrentUser,
  type PaginatedResult,
  type Project,
  type RoleRecord,
  type UserAccount,
} from './api'
import './live-api.css'

export interface LiveAccessViewProps {
  currentUser: CurrentUser
}

const PORTFOLIO_ROLES = new Set(['Administrator', 'CEO', 'Auditor'])

function errorMessage(error: unknown): string {
  if (error instanceof ApiError || error instanceof Error) {
    return error.message
  }

  return 'Something went wrong. Please try again.'
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('')
}

function sameIds(left: number[], right: number[]): boolean {
  if (left.length !== right.length) return false

  const rightIds = new Set(right)
  return left.every((id) => rightIds.has(id))
}

async function collectPages<T>(
  loadPage: (page: number) => Promise<PaginatedResult<T>>,
): Promise<T[]> {
  const firstPage = await loadPage(1)
  const items = [...firstPage.items]

  for (let page = 2; page <= firstPage.totalPages; page += 1) {
    const nextPage = await loadPage(page)
    items.push(...nextPage.items)
  }

  return items
}

export function LiveAccessView({ currentUser }: LiveAccessViewProps) {
  const [searchParams, setSearchParams] = useSearchParams()
  const section = searchParams.get('section') === 'accounts' ? 'accounts' : 'requests'
  const linkedRequestId = section === 'requests' ? searchParams.get('requestId') : null
  const [users, setUsers] = useState<UserAccount[]>([])
  const [pendingRequests, setPendingRequests] = useState<AccessRequest[]>([])
  const [roles, setRoles] = useState<RoleRecord[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [selectedUserId, setSelectedUserId] = useState<number | null>(null)
  const [savedProjectIds, setSavedProjectIds] = useState<number[]>([])
  const [draftProjectIds, setDraftProjectIds] = useState<number[]>([])
  const [loading, setLoading] = useState(true)
  const [assignmentsUserId, setAssignmentsUserId] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)
  const [changingStatus, setChangingStatus] = useState(false)
  const [confirmingDeactivate, setConfirmingDeactivate] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [assignmentError, setAssignmentError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [requestsLoadError, setRequestsLoadError] = useState<string | null>(null)
  const [projectsLoadError, setProjectsLoadError] = useState<string | null>(null)
  const [accountsLoadError, setAccountsLoadError] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [selectedRequestId, setSelectedRequestId] = useState<number | null>(null)
  const [reviewingRequestId, setReviewingRequestId] = useState<number | null>(null)
  const [approvalRoleId, setApprovalRoleId] = useState<number | null>(null)
  const [approvalProjectIds, setApprovalProjectIds] = useState<number[]>([])
  const [emailDraft, setEmailDraft] = useState<{ userId: number; value: string } | null>(null)
  const [savingEmail, setSavingEmail] = useState(false)
  const [roleDraft, setRoleDraft] = useState<{ userId: number; roleId: number } | null>(null)
  const [confirmingRole, setConfirmingRole] = useState(false)
  const [savingRole, setSavingRole] = useState(false)

  const selectedUser = users.find((user) => user.id === selectedUserId) ?? null
  const selectedHasPortfolioAccess = selectedUser
    ? PORTFOLIO_ROLES.has(selectedUser.roleName)
    : false
  const selectedIsCurrentUser = selectedUser?.id === currentUser.id
  const assignmentsLoading =
    selectedUserId !== null && assignmentsUserId !== selectedUserId
  const canEditAssignments = Boolean(
    selectedUser?.isActive && !selectedHasPortfolioAccess && !assignmentsLoading,
  )
  const assignmentsChanged = !sameIds(savedProjectIds, draftProjectIds)
  const savedEmailValue = selectedUser?.email ?? ''
  const emailValue = emailDraft && emailDraft.userId === selectedUserId ? emailDraft.value : savedEmailValue
  const emailChanged = emailValue.trim() !== '' && emailValue.trim().toLowerCase() !== savedEmailValue.trim().toLowerCase()
  // Administrator is never handed out here, but an existing Administrator account still shows its own role.
  const assignableRoles = roles.filter((role) => role.roleName !== 'Administrator')
  // Procurement Officer is no longer used (the Finance Officer buys); it stays only on accounts that still have it.
  const roleOptions = roles.filter((role) => (role.roleName !== 'Administrator' && (role.roleName as string) !== 'Procurement Officer') || role.id === selectedUser?.roleId)
  const roleValue = roleDraft && roleDraft.userId === selectedUserId ? roleDraft.roleId : selectedUser?.roleId ?? null
  const roleChanged = selectedUser !== null && roleValue !== null && roleValue !== selectedUser.roleId
  const nextRole = roles.find((role) => role.id === roleValue) ?? null
  const selectedRequest = pendingRequests.find((request) => linkedRequestId === null
    ? request.id === selectedRequestId
    : String(request.id) === linkedRequestId) ?? null
  const approvalRole = roles.find((role) => role.id === approvalRoleId) ?? null
  const approvalHasPortfolioAccess = approvalRole
    ? PORTFOLIO_ROLES.has(approvalRole.roleName)
    : false
  const requestSectionError = requestsLoadError
    ?? (pendingRequests.length > 0 && !approvalHasPortfolioAccess ? projectsLoadError : null)

  const visibleUsers = users

  useEffect(() => {
    if (currentUser.role !== 'Administrator') {
      return
    }

    const controller = new AbortController()

    Promise.allSettled([
      collectPages((page) => usersApi.list({ page, pageSize: 100 }, controller.signal)),
      collectPages((page) => projectsApi.list({ page, pageSize: 100 }, controller.signal)),
      collectPages((page) => accessRequestsApi.list('Pending', controller.signal, page)),
      rolesApi.list(controller.signal),
    ])
      .then(([usersResult, projectsResult, requestsResult, rolesResult]) => {
        if (controller.signal.aborted) return

        const requestProblems: string[] = []
        const accountProblems: string[] = []

        if (usersResult.status === 'fulfilled') {
          const sortedUsers = [...usersResult.value].sort((left, right) =>
            left.fullName.localeCompare(right.fullName),
          )
          const preferredUser =
            sortedUsers.find(
              (user) => user.isActive && !PORTFOLIO_ROLES.has(user.roleName),
            ) ??
            sortedUsers.find((user) => user.id !== currentUser.id) ??
            sortedUsers[0]

          setUsers(sortedUsers)
          setSelectedUserId((current) => {
            if (current && sortedUsers.some((user) => user.id === current)) return current
            return preferredUser?.id ?? null
          })
        } else if (!(usersResult.reason instanceof DOMException && usersResult.reason.name === 'AbortError')) {
          accountProblems.push(errorMessage(usersResult.reason))
        }

        if (projectsResult.status === 'fulfilled') {
          setProjects(
            [...projectsResult.value].sort((left, right) => left.name.localeCompare(right.name)),
          )
          setProjectsLoadError(null)
        } else if (!(projectsResult.reason instanceof DOMException && projectsResult.reason.name === 'AbortError')) {
          const problem = errorMessage(projectsResult.reason)
          setProjectsLoadError(problem)
          accountProblems.push(problem)
        }

        if (requestsResult.status === 'fulfilled') {
          setPendingRequests(requestsResult.value)
          setSelectedRequestId(requestsResult.value[0]?.id ?? null)
          setApprovalProjectIds([])
        } else if (!(requestsResult.reason instanceof DOMException && requestsResult.reason.name === 'AbortError')) {
          requestProblems.push(errorMessage(requestsResult.reason))
        }

        if (rolesResult.status === 'fulfilled') {
          setRoles(rolesResult.value.items)
          // No preselected role: the Administrator has to choose one for every request.
          setApprovalRoleId(null)
        } else if (!(rolesResult.reason instanceof DOMException && rolesResult.reason.name === 'AbortError')) {
          requestProblems.push(errorMessage(rolesResult.reason))
        }

        setRequestsLoadError(requestProblems.join(' ') || null)
        setAccountsLoadError(accountProblems.join(' ') || null)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })

    return () => controller.abort()
  }, [currentUser.id, currentUser.role, refreshKey])

  useEffect(() => {
    if (currentUser.role !== 'Administrator' || selectedUserId === null) {
      return
    }

    const controller = new AbortController()

    authApi
      .getProjectAssignments(selectedUserId, controller.signal)
      .then((assignments) => {
        const projectIds = assignments.map((project) => project.id)
        setSavedProjectIds(projectIds)
        setDraftProjectIds(projectIds)
        setAssignmentError(null)
        setAssignmentsUserId(selectedUserId)
      })
      .catch((requestError: unknown) => {
        if (!(requestError instanceof DOMException && requestError.name === 'AbortError')) {
          setSavedProjectIds([])
          setDraftProjectIds([])
          setAssignmentError(errorMessage(requestError))
          setAssignmentsUserId(selectedUserId)
        }
      })

    return () => controller.abort()
  }, [currentUser.role, selectedUserId])

  function toggleProject(projectId: number) {
    if (!canEditAssignments) return

    setDraftProjectIds((current) =>
      current.includes(projectId)
        ? current.filter((id) => id !== projectId)
        : [...current, projectId],
    )
    setMessage(null)
  }

  async function saveAssignments() {
    if (!selectedUser || !canEditAssignments || !assignmentsChanged) return

    setSaving(true)
    setAssignmentError(null)
    setMessage(null)
    try {
      const assignments = await authApi.replaceProjectAssignments(selectedUser.id, {
        projectIds: draftProjectIds,
      })
      const projectIds = assignments.map((project: AssignedProject) => project.id)
      setSavedProjectIds(projectIds)
      setDraftProjectIds(projectIds)
      setMessage(`Project access saved for ${selectedUser.fullName}.`)
    } catch (requestError) {
      setAssignmentError(errorMessage(requestError))
    } finally {
      setSaving(false)
    }
  }

  async function changeActiveStatus(isActive: boolean) {
    if (!selectedUser || (selectedIsCurrentUser && !isActive)) return

    setChangingStatus(true)
    setAssignmentError(null)
    setMessage(null)
    try {
      const changedUser = await usersApi.setActiveStatus(selectedUser.id, { isActive })
      setUsers((current) =>
        current.map((user) => (user.id === changedUser.id ? changedUser : user)),
      )
      setConfirmingDeactivate(false)
      setMessage(
        isActive
          ? `${changedUser.fullName} can sign in again.`
          : `${changedUser.fullName} can no longer sign in. Existing assignment history was kept.`,
      )
    } catch (requestError) {
      setAssignmentError(errorMessage(requestError))
    } finally {
      setChangingStatus(false)
    }
  }

  async function saveEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedUser || !emailChanged) return

    setSavingEmail(true)
    setAssignmentError(null)
    setMessage(null)
    try {
      const changedUser = await usersApi.update(selectedUser.id, {
        username: selectedUser.username,
        fullName: selectedUser.fullName,
        email: emailValue.trim(),
        roleId: selectedUser.roleId,
      })
      setUsers((current) =>
        current.map((user) => (user.id === changedUser.id ? changedUser : user)),
      )
      setEmailDraft(null)
      setMessage(
        changedUser.emailVerified
          ? `Email address saved for ${changedUser.fullName}.`
          : `Email address saved for ${changedUser.fullName}. They confirm it from their account menu, or with the code emailed the next time they change their password.`,
      )
    } catch (requestError) {
      setAssignmentError(errorMessage(requestError))
    } finally {
      setSavingEmail(false)
    }
  }

  async function saveRole() {
    if (!selectedUser || !roleChanged || roleValue === null) return

    setSavingRole(true)
    setAssignmentError(null)
    setMessage(null)
    try {
      const changedUser = await usersApi.update(selectedUser.id, {
        username: selectedUser.username,
        fullName: selectedUser.fullName,
        email: selectedUser.email,
        roleId: roleValue,
      })
      setUsers((current) =>
        current.map((user) => (user.id === changedUser.id ? changedUser : user)),
      )
      setRoleDraft(null)
      setConfirmingRole(false)
      setMessage(
        PORTFOLIO_ROLES.has(changedUser.roleName)
          ? `${changedUser.fullName} is now ${changedUser.roleName} and can see every project. They sign in again to continue.`
          : `${changedUser.fullName} is now ${changedUser.roleName}. Check their project access below; they sign in again to continue.`,
      )
    } catch (requestError) {
      setAssignmentError(errorMessage(requestError))
    } finally {
      setSavingRole(false)
    }
  }

  async function approveRequest(request: AccessRequest) {
    if (!approvalRoleId || (!approvalHasPortfolioAccess && approvalProjectIds.length === 0)) return
    setReviewingRequestId(request.id)
    setError(null)
    try {
      await accessRequestsApi.approve(request.id, {
        roleId: approvalRoleId,
        projectIds: approvalHasPortfolioAccess ? [] : approvalProjectIds,
      })
      setMessage(`${request.username} approved.`)
      setApprovalProjectIds([])
      setRefreshKey(value => value + 1)
    } catch (requestError) {
      setError(errorMessage(requestError))
    } finally {
      setReviewingRequestId(null)
    }
  }

  async function rejectRequest(request: AccessRequest) {
    setReviewingRequestId(request.id)
    setError(null)
    try {
      await accessRequestsApi.reject(request.id, 'Access request declined by Administrator')
      setMessage(`${request.username}'s request was declined.`)
      setRefreshKey(value => value + 1)
    } catch (requestError) {
      setError(errorMessage(requestError))
    } finally {
      setReviewingRequestId(null)
    }
  }

  function openSection(nextSection: 'requests' | 'accounts') {
    if (linkedRequestId !== null) {
      setApprovalRoleId(null)
      setApprovalProjectIds([])
      setError(null)
    }
    setSearchParams(nextSection === 'accounts' ? { section: 'accounts' } : {}, { replace: true })
  }

  if (currentUser.role !== 'Administrator') {
    return (
      <div className="lav-view">
        <div className="lav-empty">
          <span aria-hidden="true" />
          <h3>Administrator access only</h3>
          <p>Join requests, account status and project assignments are managed by the Administrator.</p>
        </div>
      </div>
    )
  }

  return (
    <div className="lav-view">
      <header className="lav-page-head">
        <div>
          <span className="lav-kicker">Administrator workspace</span>
          <h1>Access</h1>
        </div>
        <span className="lav-count-chip">
          {section === 'requests'
            ? `${pendingRequests.length} waiting`
            : `${users.filter((user) => user.isActive).length} active`}
        </span>
      </header>

      <nav className="lav-access-section-nav" aria-label="Administrator access sections">
        <button
          type="button"
          className={section === 'requests' ? 'active' : ''}
          aria-current={section === 'requests' ? 'page' : undefined}
          onClick={() => openSection('requests')}
        >
          Join requests
          {pendingRequests.length > 0 && <span>{pendingRequests.length}</span>}
        </button>
        <button
          type="button"
          className={section === 'accounts' ? 'active' : ''}
          aria-current={section === 'accounts' ? 'page' : undefined}
          onClick={() => openSection('accounts')}
        >
          Team accounts
          <span>{users.length}</span>
        </button>
      </nav>

      {error && (
        <div className="lav-notice error" role="alert">
          {error}{' '}
          <button
            type="button"
            onClick={() => {
              setLoading(true)
              setError(null)
              setRefreshKey((value) => value + 1)
            }}
          >
            Try again
          </button>
        </div>
      )}

      {message && (
        <div className="lav-notice success" role="status">
          {message}
        </div>
      )}

      {!loading && section === 'requests' && <section className="lav-panel lav-access-requests">
        <header className="lav-panel-head">
          <div><h2>Join requests</h2></div>
          <span className={`lav-count-chip ${pendingRequests.length ? 'attention' : ''}`}>{pendingRequests.length}</span>
        </header>

        {requestSectionError && (
          <div className="lav-notice error" role="alert">
            {requestSectionError}{' '}
            <button type="button" onClick={() => {
              setLoading(true)
              setRequestsLoadError(null)
              setProjectsLoadError(null)
              setRefreshKey((value) => value + 1)
            }}>Try again</button>
          </div>
        )}

        {linkedRequestId !== null && !selectedRequest ? (
          !requestsLoadError && <div className="lav-access-auto">
            {!message && <strong>This request is no longer in the pending queue.</strong>}
            <button className="lav-button secondary" type="button" onClick={() => openSection('requests')}>View join requests</button>
          </div>
        ) : pendingRequests.length === 0 ? (
          !requestsLoadError && <div className="lav-access-auto"><strong>No requests waiting</strong></div>
        ) : selectedRequest && (
          <>
            <div className="lav-request-picker">
              <label>
                <span>Request</span>
                <select
                  value={selectedRequest.id}
                  onChange={(event) => {
                    const requestId = event.currentTarget.value
                    if (linkedRequestId === null) setSelectedRequestId(Number(requestId))
                    else setSearchParams({ requestId }, { replace: true })
                    setApprovalRoleId(null)
                    setApprovalProjectIds([])
                    setError(null)
                  }}
                >
                  {pendingRequests.map((request) => (
                    <option key={request.id} value={request.id}>@{request.username} · {request.email}</option>
                  ))}
                </select>
              </label>
            </div>

            <div className="lav-request-list">
              <article key={selectedRequest.id}>
                <div>
                  <strong>@{selectedRequest.username}</strong>
                  <span>{selectedRequest.email}</span>
                  <small>{new Date(selectedRequest.requestedAt).toLocaleString()}</small>
                </div>
                <label>
                  <span>Role</span>
                  <select
                    required
                    value={approvalRoleId ?? ''}
                    onChange={(event) => {
                      const nextRoleId = Number(event.currentTarget.value)
                      setApprovalRoleId(nextRoleId)
                      if (PORTFOLIO_ROLES.has(roles.find((role) => role.id === nextRoleId)?.roleName ?? '')) {
                        setApprovalProjectIds([])
                      }
                    }}
                  >
                    <option value="" disabled>Choose role</option>
                    {assignableRoles.map((role) => <option key={role.id} value={role.id}>{role.roleName}</option>)}
                  </select>
                  {!approvalRoleId && <span className="lav-request-project-required">Choose a role.</span>}
                </label>
                {approvalHasPortfolioAccess ? (
                  <div className="lav-request-portfolio">
                    <strong>Project access</strong>
                    <span>All projects</span>
                  </div>
                ) : (
                  <div className="lav-request-projects">
                    {projects.map((project) => <label key={project.id}>
                      <input
                        type="checkbox"
                        checked={approvalProjectIds.includes(project.id)}
                        onChange={() => setApprovalProjectIds((ids) => ids.includes(project.id) ? ids.filter((id) => id !== project.id) : [...ids, project.id])}
                      />
                      <span>{project.name}</span>
                    </label>)}
                    {projects.length > 0 && approvalProjectIds.length === 0 && <span className="lav-request-project-required">Select at least one project.</span>}
                  </div>
                )}
                <div className="lav-request-actions">
                  <button className="lav-button secondary" disabled={reviewingRequestId !== null} onClick={() => void rejectRequest(selectedRequest)}>Decline</button>
                  <button className="lav-button primary" disabled={!approvalRoleId || reviewingRequestId !== null || Boolean(requestsLoadError) || (!approvalHasPortfolioAccess && (Boolean(projectsLoadError) || approvalProjectIds.length === 0))} onClick={() => void approveRequest(selectedRequest)}>{reviewingRequestId === selectedRequest.id ? 'Saving…' : 'Approve'}</button>
                </div>
              </article>
            </div>
          </>
        )}
      </section>}

      {loading ? (
        <div className="lav-loading" role="status">
          <span className="loading-spinner" aria-hidden="true" />
          <p>Loading team access…</p>
        </div>
      ) : section === 'accounts' && (
        <>
          {accountsLoadError && (
            <div className="lav-notice error" role="alert">
              {accountsLoadError}{' '}
              <button type="button" onClick={() => {
                setLoading(true)
                setAccountsLoadError(null)
                setRefreshKey((value) => value + 1)
              }}>Try again</button>
            </div>
          )}
          {users.length === 0 ? (
            !accountsLoadError && <div className="lav-empty">
              <span aria-hidden="true">0</span>
              <h3>No user accounts found</h3>
            </div>
          ) : <div className="lav-access-layout">
          <section className="lav-panel lav-access-users" aria-labelledby="access-users-title">
            <header className="lav-panel-head lav-access-users-head">
              <div>
                <span className="lav-kicker">People</span>
                <h2 id="access-users-title">User accounts</h2>
              </div>
              <span className="lav-count-chip">{users.length}</span>
            </header>
            <ul className="lav-access-user-list">
              {visibleUsers.length ? (
                visibleUsers.map((user) => (
                  <li key={user.id}>
                    <button
                      type="button"
                      className={selectedUserId === user.id ? 'active' : ''}
                      onClick={() => {
                        setSelectedUserId(user.id)
                        setAssignmentError(null)
                        setConfirmingDeactivate(false)
                        setConfirmingRole(false)
                        setMessage(null)
                      }}
                      aria-current={selectedUserId === user.id ? 'true' : undefined}
                    >
                      <span className="lav-access-avatar" aria-hidden="true">
                        {initials(user.fullName)}
                      </span>
                      <span className="lav-access-user-copy">
                        <strong>{user.fullName}</strong>
                        <small>{user.roleName}</small>
                        <span>@{user.username} · {user.email}</span>
                      </span>
                      <i className={`lav-access-state ${user.isActive ? 'active' : 'inactive'}`}>
                        {user.isActive ? 'Active' : 'Inactive'}
                      </i>
                    </button>
                  </li>
                ))
              ) : (
                <li className="lav-access-no-results">No accounts are available.</li>
              )}
            </ul>
          </section>

          {selectedUser && (
            <section className="lav-panel lav-access-detail" aria-labelledby="access-detail-title">
              <header className="lav-access-person-head">
                <span className="lav-access-avatar large" aria-hidden="true">
                  {initials(selectedUser.fullName)}
                </span>
                <div>
                  <span className="lav-kicker">Selected account</span>
                  <h2 id="access-detail-title">{selectedUser.fullName}</h2>
                  <p>
                    @{selectedUser.username} · {selectedUser.roleName} · {selectedUser.email}
                  </p>
                </div>
                <span
                  className={`lav-status ${selectedUser.isActive ? 'success' : 'danger'}`}
                >
                  {selectedUser.isActive ? 'Can sign in' : 'Sign-in blocked'}
                </span>
              </header>

              {assignmentError && (
                <div className="lav-notice error" role="alert">
                  {assignmentError}
                </div>
              )}

              <div className="lav-access-body">
                <section className="lav-access-section" aria-labelledby="account-role-title">
                  <div className="lav-access-section-head">
                    <div>
                      <h3 id="account-role-title">Role</h3>
                      <p>The role decides what this person sees and does. Changing it signs them out, and they sign in again with the new role.</p>
                    </div>
                    {roleChanged && <span className="lav-count-chip attention">Unsaved</span>}
                  </div>

                  {selectedIsCurrentUser ? (
                    <div className="lav-access-self-note">
                      <strong>This is your signed-in account</strong>
                      <p>Use another Administrator account to change your own role.</p>
                    </div>
                  ) : (
                    <>
                      <div className="lav-field">
                        <select
                          aria-label={`Role for ${selectedUser.fullName}`}
                          value={roleValue ?? ''}
                          disabled={savingRole || roleOptions.length === 0}
                          onChange={(event) => {
                            setRoleDraft({ userId: selectedUser.id, roleId: Number(event.currentTarget.value) })
                            setConfirmingRole(false)
                            setMessage(null)
                          }}
                        >
                          {roleOptions.map((role) => <option key={role.id} value={role.id}>{role.roleName}</option>)}
                        </select>
                      </div>

                      {confirmingRole && roleChanged && nextRole ? (
                        <div className="lav-access-confirm lav-access-role-confirm" role="group" aria-label="Confirm role change">
                          <div>
                            <strong>Change {selectedUser.fullName} from {selectedUser.roleName} to {nextRole.roleName}?</strong>
                            <p>
                              Finish anything only they can complete as {selectedUser.roleName} first, such as materials in
                              their custody or a draft purchase order.
                              {!PORTFOLIO_ROLES.has(nextRole.roleName) && ' Then check their project access below.'}
                            </p>
                          </div>
                          <div>
                            <button
                              type="button"
                              className="lav-button secondary"
                              disabled={savingRole}
                              onClick={() => setConfirmingRole(false)}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="lav-button primary"
                              disabled={savingRole}
                              onClick={() => void saveRole()}
                            >
                              {savingRole ? 'Saving…' : 'Yes, change role'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="lav-access-save-row">
                          <button
                            type="button"
                            className="lav-button secondary"
                            disabled={!roleChanged || savingRole}
                            onClick={() => setRoleDraft(null)}
                          >
                            Discard changes
                          </button>
                          <button
                            type="button"
                            className="lav-button primary"
                            disabled={!roleChanged || savingRole}
                            onClick={() => setConfirmingRole(true)}
                          >
                            Change role
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </section>

                <section className="lav-access-section" aria-labelledby="project-access-title">
                  <div className="lav-access-section-head">
                    <div>
                      <h3 id="project-access-title">Project access</h3>
                      <p>
                        {draftProjectIds.length} of {projects.length} projects selected
                      </p>
                    </div>
                    {assignmentsChanged && canEditAssignments && (
                      <span className="lav-count-chip attention">Unsaved</span>
                    )}
                  </div>

                  {selectedHasPortfolioAccess ? (
                    <div className="lav-access-auto">
                      <strong>Portfolio access is automatic</strong>
                      <p>
                        {selectedUser.roleName} can see every project, so individual site
                        assignments are not required.
                      </p>
                    </div>
                  ) : assignmentsLoading ? (
                    <div className="lav-access-inline-loading" role="status">
                      Loading project assignments…
                    </div>
                  ) : projects.length === 0 ? (
                    <div className="lav-access-auto">
                      <strong>No projects are available</strong>
                      <p>Create a project before assigning site access.</p>
                    </div>
                  ) : (
                    <fieldset className="lav-access-projects" disabled={!canEditAssignments}>
                      <legend className="lav-visually-hidden">
                        Projects assigned to {selectedUser.fullName}
                      </legend>
                      {projects.map((project) => {
                        const checked = draftProjectIds.includes(project.id)
                        return (
                          <label key={project.id} className={checked ? 'checked' : ''}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleProject(project.id)}
                            />
                            <span>
                              <strong>{project.name}</strong>
                              <small>{project.location || 'Location not recorded'}</small>
                            </span>
                          </label>
                        )
                      })}
                    </fieldset>
                  )}

                  {!selectedUser.isActive && !selectedHasPortfolioAccess && (
                    <p className="lav-access-help">
                      Activate this account before changing its project access.
                    </p>
                  )}

                  {!selectedHasPortfolioAccess && (
                    <div className="lav-access-save-row">
                      <button
                        type="button"
                        className="lav-button secondary"
                        disabled={!assignmentsChanged || saving || assignmentsLoading}
                        onClick={() => setDraftProjectIds(savedProjectIds)}
                      >
                        Discard changes
                      </button>
                      <button
                        type="button"
                        className="lav-button primary"
                        disabled={!canEditAssignments || !assignmentsChanged || saving}
                        onClick={() => void saveAssignments()}
                      >
                        {saving ? 'Saving…' : 'Save project access'}
                      </button>
                    </div>
                  )}
                </section>

                <section className="lav-access-section" aria-labelledby="email-address-title">
                  <div className="lav-access-section-head">
                    <div>
                      <h3 id="email-address-title">Email address</h3>
                      <p>Codes to change or reset the password are emailed here. A new address must be confirmed again.</p>
                    </div>
                    <span className={`lav-count-chip ${selectedUser.emailVerified ? '' : 'attention'}`}>
                      {selectedUser.emailVerified ? 'Confirmed' : 'Not confirmed'}
                    </span>
                  </div>

                  <form className="lav-access-email" onSubmit={(event) => void saveEmail(event)}>
                    <label className="lav-field">
                      <span>Email address</span>
                      <input
                        type="email"
                        inputMode="email"
                        autoComplete="off"
                        maxLength={254}
                        placeholder="name@company.co.ke"
                        value={emailValue}
                        onChange={(event) => {
                          setEmailDraft({ userId: selectedUser.id, value: event.currentTarget.value })
                          setMessage(null)
                        }}
                      />
                    </label>
                    <div className="lav-access-save-row">
                      <button
                        type="button"
                        className="lav-button secondary"
                        disabled={!emailChanged || savingEmail}
                        onClick={() => setEmailDraft(null)}
                      >
                        Discard changes
                      </button>
                      <button
                        type="submit"
                        className="lav-button primary"
                        disabled={!emailChanged || savingEmail}
                      >
                        {savingEmail ? 'Saving…' : 'Save email address'}
                      </button>
                    </div>
                  </form>
                </section>

                <section className="lav-access-section lav-access-account" aria-labelledby="account-status-title">
                  <div className="lav-access-section-head">
                    <div>
                      <h3 id="account-status-title">Account status</h3>
                      <p>Blocking sign-in does not erase the person’s audit history.</p>
                    </div>
                  </div>

                  {selectedIsCurrentUser && selectedUser.isActive ? (
                    <div className="lav-access-self-note">
                      <strong>This is your signed-in account</strong>
                      <p>Use another Administrator account if this account ever needs to be deactivated.</p>
                    </div>
                  ) : selectedUser.isActive ? (
                    confirmingDeactivate ? (
                      <div className="lav-access-confirm" role="group" aria-label="Confirm deactivation">
                        <div>
                          <strong>Block {selectedUser.fullName} from signing in?</strong>
                          <p>The account can be activated again later.</p>
                        </div>
                        <div>
                          <button
                            type="button"
                            className="lav-button secondary"
                            disabled={changingStatus}
                            onClick={() => setConfirmingDeactivate(false)}
                          >
                            Keep active
                          </button>
                          <button
                            type="button"
                            className="lav-button danger"
                            disabled={changingStatus}
                            onClick={() => void changeActiveStatus(false)}
                          >
                            {changingStatus ? 'Deactivating…' : 'Yes, deactivate'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="lav-button danger-outline"
                        onClick={() => setConfirmingDeactivate(true)}
                      >
                        Review deactivation
                      </button>
                    )
                  ) : (
                    <button
                      type="button"
                      className="lav-button primary"
                      disabled={changingStatus}
                      onClick={() => void changeActiveStatus(true)}
                    >
                      {changingStatus ? 'Activating…' : 'Activate account'}
                    </button>
                  )}
                </section>
              </div>
            </section>
          )}
          </div>}
        </>
      )}
    </div>
  )
}
