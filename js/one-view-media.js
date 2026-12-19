/**
 * OneViewMedia - reusable one-time sensitive photo viewer.
 * Usage:
 *   OneViewMedia.mount(containerEl, {
 *     src: '...',
 *     photoKey: 'order:123:seller-photo',
 *     viewerLabel: 'buyer@email.com',
 *     orderId: 123
 *   });
 */
(function (global) {
  const API = () => (global.JurabAPI || null);

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  async function fetchStatus(photoKey) {
    if (!API()) return { viewed: false };
    return API().request(`/api/photo-views/status?key=${encodeURIComponent(photoKey)}`, {
      headers: API().authHeaders()
    });
  }

  async function markViewed(photoKey, orderId) {
    if (!API()) return { viewed: true };
    return API().request('/api/photo-views/mark', {
      method: 'POST',
      headers: API().authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ key: photoKey, order_id: orderId || null })
    });
  }

  function makeWatermarkDataUrl(text) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="220">
      <style>
        text { fill: rgba(242,236,232,0.18); font-size: 14px; font-family: Arial, sans-serif; }
      </style>
      <g transform="rotate(-28 160 110)">
        <text x="10" y="50">${esc(text)}</text>
        <text x="10" y="110">${esc(text)}</text>
        <text x="10" y="170">${esc(text)}</text>
        <text x="160" y="80">${esc(text)}</text>
        <text x="160" y="140">${esc(text)}</text>
      </g>
    </svg>`;
    return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg);
  }

  async function mount(container, opts) {
    if (!container) return;
    const src = opts.src || '';
    const photoKey = opts.photoKey;
    const viewerLabel = opts.viewerLabel || 'protected';
    const orderId = opts.orderId || null;

    container.classList.add('ovm');
    container.innerHTML = `
      <div class="ovm-media">
        <img class="ovm-img" src="${esc(src)}" alt="Protected photo" draggable="false">
        <div class="ovm-watermark" aria-hidden="true"></div>
        <div class="ovm-overlay">
          <div class="ovm-overlay-inner">
            <i class="fas fa-eye-slash"></i>
            <p class="ovm-title">Sensitive photo</p>
            <p class="ovm-sub">Hold to View (1 Time Only)</p>
          </div>
        </div>
      </div>
      <p class="ovm-note">Protected one-time view. No screenshots/redistribution.</p>
    `;

    const img = container.querySelector('.ovm-img');
    const overlay = container.querySelector('.ovm-overlay');
    const wm = container.querySelector('.ovm-watermark');
    const note = container.querySelector('.ovm-note');
    let viewed = false;
    let holding = false;
    let timer = null;
    let marked = false;

    function setExpired(message) {
      viewed = true;
      holding = false;
      container.classList.remove('is-revealed');
      container.classList.add('is-expired');
      if (overlay) overlay.innerHTML = `<div class="ovm-overlay-inner"><i class="fas fa-lock"></i><p class="ovm-title">Photo Expired</p><p class="ovm-sub">${esc(message || 'Already Viewed')}</p></div>`;
      if (wm) wm.style.opacity = '0';
      if (note) note.textContent = 'This protected photo has already been viewed.';
    }

    try {
      if (photoKey) {
        const status = await fetchStatus(photoKey);
        if (status && status.viewed) {
          setExpired('Already Viewed');
          return;
        }
      }
    } catch (e) {
      // if status check fails, keep blurred but usable (server will enforce on mark)
    }

    function updateWatermark() {
      const stamp = new Date().toLocaleString();
      const text = `${viewerLabel} • ${stamp}`;
      wm.style.backgroundImage = `url("${makeWatermarkDataUrl(text)}")`;
    }

    async function expire() {
      if (marked || viewed) return;
      holding = false;
      if (timer) { clearTimeout(timer); timer = null; }
      // mark on backend first
      try {
        if (photoKey) {
          await markViewed(photoKey, orderId);
        }
      } catch (e) {
        // even if network fails, lock UI to honor one-view intent
      }
      marked = true;
      setExpired('Already Viewed');
    }

    function reveal() {
      if (viewed || marked) return;
      holding = true;
      updateWatermark();
      container.classList.add('is-revealed');
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { if (holding) expire(); }, 10000);
    }

    function hide() {
      if (viewed || marked) return;
      if (!holding) return;
      expire();
    }

    // block common actions
    container.addEventListener('contextmenu', e => e.preventDefault());
    container.addEventListener('dragstart', e => e.preventDefault());
    img.addEventListener('dragstart', e => e.preventDefault());
    container.addEventListener('copy', e => e.preventDefault());

    // pointer/touch hold
    overlay.addEventListener('pointerdown', (e) => { e.preventDefault(); reveal(); });
    overlay.addEventListener('pointerup', (e) => { e.preventDefault(); hide(); });
    overlay.addEventListener('pointerleave', (e) => { if (holding) hide(); });
    overlay.addEventListener('pointercancel', (e) => { if (holding) hide(); });

    // keyboard accessibility (hold Space/Enter)
    overlay.setAttribute('tabindex', '0');
    overlay.addEventListener('keydown', (e) => {
      if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (!holding) reveal(); }
    });
    overlay.addEventListener('keyup', (e) => {
      if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); hide(); }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden && holding && !marked && !viewed) {
        // immediately blackout/hide and mark viewed
        container.classList.remove('is-revealed');
        expire();
      }
    });
  }

  global.OneViewMedia = { mount };
})(window);
