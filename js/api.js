// Thriftloop / Jurab API config/helper
// Uses Supabase Edge Functions (api router) after migration.
(function () {
  const DEFAULT_BASE = 'http://localhost:3001';
  const API_BASE = (window.THRIFTLOOP_API_BASE || DEFAULT_BASE).replace(/\/$/, '');
  const SUPABASE_URL = (window.THRIFTLOOP_SUPABASE_URL || '').replace(/\/$/, '');
  const SUPABASE_ANON_KEY = window.THRIFTLOOP_SUPABASE_ANON_KEY || '';

  function getToken() { return localStorage.getItem('thriftloop_token'); }
  function getRefreshToken() { return localStorage.getItem('thriftloop_refresh_token'); }
  function setToken(token) {
    if (token) localStorage.setItem('thriftloop_token', token);
    else localStorage.removeItem('thriftloop_token');
  }
  function setRefreshToken(token) {
    if (token) localStorage.setItem('thriftloop_refresh_token', token);
    else localStorage.removeItem('thriftloop_refresh_token');
  }
  function setSession(session) {
    if (!session) { setToken(null); setRefreshToken(null); return; }
    if (session.token || session.access_token) setToken(session.token || session.access_token);
    if (session.refresh_token) setRefreshToken(session.refresh_token);
  }
  function clearSession() {
    setToken(null); setRefreshToken(null);
    localStorage.removeItem('thriftloop_user_type');
    localStorage.removeItem('thriftloop_current_user');
  }
  function authHeaders(extra) {
    const h = Object.assign({}, extra || {});
    if (SUPABASE_ANON_KEY) h['apikey'] = SUPABASE_ANON_KEY;
    const t = getToken();
    if (t) h['Authorization'] = 'Bearer ' + t;
    else if (SUPABASE_ANON_KEY) h['Authorization'] = 'Bearer ' + SUPABASE_ANON_KEY;
    return h;
  }

  async function refreshAccessToken() {
    const refreshToken = getRefreshToken();
    if (!refreshToken || !SUPABASE_URL || !SUPABASE_ANON_KEY) return null;
    try {
      const res = await fetch(SUPABASE_URL + '/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_ANON_KEY },
        body: JSON.stringify({ refresh_token: refreshToken })
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.access_token) return null;
      setToken(data.access_token);
      if (data.refresh_token) setRefreshToken(data.refresh_token);
      return data.access_token;
    } catch (e) {
      return null;
    }
  }

  async function request(path, options, _retried) {
    const opts = Object.assign({ headers: {} }, options || {});
    opts.headers = Object.assign({}, opts.headers);
    if (SUPABASE_ANON_KEY && !opts.headers['apikey']) opts.headers['apikey'] = SUPABASE_ANON_KEY;
    const res = await fetch(API_BASE + path, opts);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text }; }
    if (!res.ok) {
      // One retry on 401 with refreshed token
      if (res.status === 401 && !_retried && getRefreshToken()) {
        const newToken = await refreshAccessToken();
        if (newToken) {
          const retryHeaders = Object.assign({}, opts.headers, { 'Authorization': 'Bearer ' + newToken });
          return request(path, Object.assign({}, opts, { headers: retryHeaders }), true);
        }
      }
      const err = new Error((data && (data.error || data.message)) || ('Request failed: ' + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    // Capture refresh_token if backend returns it
    if (data && data.refresh_token) setRefreshToken(data.refresh_token);
    if (data && data.token) setToken(data.token);
    return data;
  }

  window.JurabAPI = {
    base: API_BASE,
    getToken, setToken, getRefreshToken, setRefreshToken, setSession, clearSession, authHeaders, request,
    url(path) { return API_BASE + path; }
  };
})();
