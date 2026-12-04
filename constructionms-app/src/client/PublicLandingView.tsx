import './live-api.css'

export default function PublicLandingView() {
  return (
    <main className="lav-public-page">
      <header className="lav-public-header">
        <div className="lav-public-brand">
          <div className="lav-login-mark" aria-hidden="true"><i /><i /><i /></div>
          <strong>Gilgal Site</strong>
        </div>
        <a className="lav-button secondary" href="/login">Staff sign in</a>
      </header>

      <section className="lav-public-hero" aria-labelledby="public-home-heading">
        <div className="lav-public-copy">
          <h1 id="public-home-heading">Construction management for site teams</h1>
          <p>Gilgal Site connects project teams, stores and finance. Follow materials from the first request through purchase, delivery and use on site.</p>
          <div className="lav-public-actions">
            <a className="lav-button primary" href="/login">Staff sign in</a>
            <a className="lav-button secondary" href="/login?mode=request">Create account</a>
          </div>
        </div>

        <section className="lav-public-scope" aria-labelledby="public-workflows-heading">
          <h2 id="public-workflows-heading">What teams manage in Gilgal Site</h2>
          <dl>
            <div>
              <dt>Projects and materials</dt>
              <dd>Track material requests and record how much material was used on each project.</dd>
            </div>
            <div>
              <dt>Purchasing and deliveries</dt>
              <dd>Create purchase orders, record supplier deliveries and check quantities received.</dd>
            </div>
            <div>
              <dt>Store inventory</dt>
              <dd>Check stock balances, record issues and transfers, and reconcile physical counts.</dd>
            </div>
            <div>
              <dt>Finance and audit</dt>
              <dd>Match invoices against orders and deliveries, track payments, and review approval history.</dd>
            </div>
          </dl>
        </section>
      </section>
    </main>
  )
}
