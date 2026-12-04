/* LEG-117: "Refresh charts" button. The server refreshes every chart unless it already did in the last 5 minutes. */
(function () {
  const btn = document.getElementById('chartsRefreshBtn');
  const msg = document.getElementById('chartsRefreshMsg');
  if (!btn || !msg) return;
  const loadedAt = Date.now();
  const ago = iso => {
    const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
    return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : Math.round(m / 60) + ' h ago';
  };
  const tabs = () => [...document.querySelectorAll('#chartMainTabs .chart-tab')];

  // after a refresh the page reloads: come back to Charts and the same chart tab
  let back = null;
  try { back = JSON.parse(sessionStorage.getItem('legion:reopenCharts') || 'null'); sessionStorage.removeItem('legion:reopenCharts'); } catch {}
  if (back) {
    showSection('charts');
    const t = tabs()[back.tab];
    if (t) t.click();
    msg.textContent = 'Charts refreshed ✓';
  } else {
    fetch('/api/charts/status').then(r => r.json())
      .then(s => { msg.textContent = s.running ? 'Refreshing…' : s.updatedAt ? 'Updated ' + ago(s.updatedAt) : ''; })
      .catch(() => {});
  }

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    msg.textContent = 'Refreshing… (can take up to a minute)';
    try {
      const r = await fetch('/api/charts/refresh', { method: 'POST' });
      const s = await r.json();
      if (!r.ok) { msg.textContent = r.status === 401 ? 'Please log in again.' : (s.error || 'Refresh failed.'); return; }
      if (s.status === 'updated' || Date.parse(s.updatedAt) > loadedAt) {
        try { sessionStorage.setItem('legion:reopenCharts', JSON.stringify({ tab: tabs().findIndex(b => b.classList.contains('active')) })); } catch {}
        return location.reload();
      }
      msg.textContent = 'Already up to date — updated ' + ago(s.updatedAt) + '.';
    } catch { msg.textContent = 'Network error — try again.'; }
    finally { btn.disabled = false; }
  });
})();
