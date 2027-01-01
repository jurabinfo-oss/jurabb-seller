function esc(v) { return String(v == null ? '' : v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }
function money(v) { return '₹' + Number(v || 0).toLocaleString('en-IN'); }
function dateText(v) { if (!v) return '-'; const d = new Date(v); return isNaN(d.getTime()) ? String(v) : d.toLocaleDateString('en-IN', {day:'numeric', month:'short', year:'numeric'}); }
function setText(id, value) { const el = document.getElementById(id); if (el) el.textContent = value; }
function showMsg(id, text, type) { const el = document.getElementById(id); if (!el) return; el.className = 'auth-message show ' + (type||'error'); el.textContent = text; }
function clearMsg(id) { const el = document.getElementById(id); if (!el) return; el.className = 'auth-message'; el.textContent=''; }

function showSection(sectionName, evt) {
    document.querySelectorAll('.content-section').forEach(s => s.classList.remove('active'));
    const target = document.getElementById(sectionName);
    if (target) target.classList.add('active');
    document.querySelectorAll('.account-nav-btn').forEach(n => n.classList.remove('active'));
    const e = evt || (typeof event !== 'undefined' ? event : null);
    if (e && e.target) {
        const btn = e.target.closest('.account-nav-btn') || e.target;
        btn.classList.add('active');
    } else {
        const btn = document.querySelector('.account-nav-btn[data-section="' + sectionName + '"]');
        if (btn) btn.classList.add('active');
    }
    setText('sectionTitle', sectionName === 'orders' ? 'My Orders' : 'My Profile');
}

async function apiGet(path) {
    if (!window.JurabAPI) throw new Error('API unavailable');
    return window.JurabAPI.request(path, { headers: window.JurabAPI.authHeaders() });
}

function nextDestination() {
    const params = new URLSearchParams(window.location.search);
    if (params.get('next') === 'checkout') return '../index.html?checkout=1';
    if (params.get('next') === 'return') {
        const target = sessionStorage.getItem('jurab_return_to');
        sessionStorage.removeItem('jurab_return_to');
        if (target) return target;
        return '../index.html';
    }
    return null;
}

function showAuth() {
    document.getElementById('authShell').classList.remove('hidden');
    document.getElementById('accountShell').classList.remove('active');
    document.getElementById('userProfile').style.display = 'none';
    setText('sectionTitle', 'My Account');
}

function showAccount() {
    document.getElementById('authShell').classList.add('hidden');
    document.getElementById('accountShell').classList.add('active');
    document.getElementById('userProfile').style.display = 'flex';
}

async function loadAccount() {
    const token = localStorage.getItem('thriftloop_token');
    const role = (localStorage.getItem('thriftloop_user_type') || '').toLowerCase();
    if (!token) { showAuth(); return; }
    if (role === 'seller') { window.location.href = '../seller/dashboard/'; return; }
    if (role === 'admin') { window.location.href = '../admin/dashboard/'; return; }
    if (role && role !== 'customer') { showAuth(); return; }

    try {
        const data = await apiGet('/api/auth/me');
        const user = data.user || {};
        const roleNow = (user.role || 'customer').toLowerCase();
        if (roleNow === 'seller') { window.location.href = '../seller/dashboard/'; return; }
        if (roleNow === 'admin') { window.location.href = '../admin/dashboard/'; return; }
        const name = user.name || (user.email && user.email.split('@')[0]) || 'Buyer';
        localStorage.setItem('thriftloop_user_type', 'customer');
        localStorage.setItem('thriftloop_current_user', JSON.stringify(user));
        setText('headerName', name);
        setText('headerAvatar', name.slice(0, 1).toUpperCase());
        const nameInput = document.getElementById('profileName');
        const emailInput = document.getElementById('profileEmail');
        if (nameInput) nameInput.value = name;
        if (emailInput) emailInput.value = user.email || '';
        showAccount();
        await loadOrders();
        const next = nextDestination();
        if (next) {
            // Keep the account visible briefly? No, go back to checkout.
            window.location.href = next;
        }
    } catch (e) {
        // token invalid/expired
        localStorage.removeItem('thriftloop_token');
        localStorage.removeItem('thriftloop_user_type');
        localStorage.removeItem('thriftloop_current_user');
        showAuth();
    }
}

async function loadOrders() {
    const list = document.getElementById('ordersList');
    try {
        const data = await apiGet('/api/orders');
        const orders = data.orders || [];
        list.innerHTML = orders.length
            ? orders.map(o => `
                <div class="order-card">
                    <div class="order-card-header">
                        <div class="order-basic-info">
                            <h4>Order #${esc(o.order_code)}</h4>
                            <p class="order-date">Placed on ${dateText(o.created_at)}</p>
                        </div>
                        <span class="status-badge pending">${esc(o.status)}</span>
                    </div>
                    <div class="order-card-body">
                        <div class="order-product-info">
                            <div class="product-details">
                                <h5>${esc(o.product_name || ('Product #' + o.product_id))}</h5>
                                <p class="product-price">${money(o.amount)}</p>
                            </div>
                        </div>
                        <div class="order-tracking">
                            <p><strong>Delivery to:</strong> ${esc(o.buyer_delivery_address)}</p>
                            <p><strong>Preferred time:</strong> ${esc(o.preferred_delivery_time || 'Any')}</p>
                            <p><strong>Seller:</strong> ${esc(o.seller_code || 'Jurab Seller')}</p>
                        </div>
                    </div>
                </div>`).join('')
            : '<p class="empty-note">No orders yet. Start shopping to place your first order.</p>';
    } catch (e) {
        list.innerHTML = '<p class="empty-note">Could not load orders. Please try again later.</p>';
    }
}

async function handleLogin(e) {
    e.preventDefault();
    clearMsg('loginMessage');
    const email = document.getElementById('loginEmail').value.trim();
    const password = document.getElementById('loginPassword').value;
    try {
        const data = await window.JurabAPI.request('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password, role: 'customer' })
        });
        const user = data.user || {};
        if ((user.role || '').toLowerCase() !== 'customer') {
            showMsg('loginMessage', 'This page is for customer accounts only.', 'error');
            return;
        }
        localStorage.setItem('thriftloop_token', data.token);
        if (data.refresh_token) localStorage.setItem('thriftloop_refresh_token', data.refresh_token);
        localStorage.setItem('thriftloop_user_type', 'customer');
        localStorage.setItem('thriftloop_current_user', JSON.stringify(user));
        const next = nextDestination();
        if (next) { window.location.href = next; return; }
        await loadAccount();
    } catch (err) {
        showMsg('loginMessage', err.status ? 'Invalid email or password.' : 'Could not connect. Please try again.', 'error');
    }
}

async function handleSignup(e) {
    e.preventDefault();
    clearMsg('signupMessage');
    const name = document.getElementById('signupName').value.trim();
    const email = document.getElementById('signupEmail').value.trim();
    const phone = document.getElementById('signupPhone').value.trim();
    const password = document.getElementById('signupPassword').value;
    if (password.length < 6) { showMsg('signupMessage', 'Password must be at least 6 characters.'); return; }
    try {
        const data = await window.JurabAPI.request('/api/auth/register-customer', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password, name, phone })
        });
        localStorage.setItem('thriftloop_token', data.token);
        if (data.refresh_token) localStorage.setItem('thriftloop_refresh_token', data.refresh_token);
        localStorage.setItem('thriftloop_user_type', 'customer');
        localStorage.setItem('thriftloop_current_user', JSON.stringify(data.user || {}));
        const next = nextDestination();
        if (next) { window.location.href = next; return; }
        await loadAccount();
    } catch (err) {
        showMsg('signupMessage', err.status ? (err.message || 'Could not create account.') : 'Could not connect. Please try again.', 'error');
    }
}

async function logoutCustomer() {
    const token = localStorage.getItem('thriftloop_token');
    try {
        if (token && window.JurabAPI) {
            await window.JurabAPI.request('/api/auth/logout', { method: 'POST', headers: window.JurabAPI.authHeaders() });
        }
    } catch (e) { /* ignore */ }
    localStorage.removeItem('thriftloop_token');
    localStorage.removeItem('thriftloop_user_type');
    localStorage.removeItem('thriftloop_current_user');
    window.location.href = '../index.html';
}

function toggleSidebar(force) {
    const sidebar = document.querySelector('.sidebar');
    const overlay = document.getElementById('sidebarOverlay');
    if (!sidebar) return;
    const open = typeof force === 'boolean' ? force : !sidebar.classList.contains('open');
    sidebar.classList.toggle('open', open);
    if (overlay) overlay.classList.toggle('active', open);
}
window.toggleSidebar = toggleSidebar;
window.logoutCustomer = logoutCustomer;
window.showSection = showSection;

document.addEventListener('DOMContentLoaded', function () {
    document.getElementById('customerLoginForm').addEventListener('submit', handleLogin);
    document.getElementById('customerSignupForm').addEventListener('submit', handleSignup);
    if (window.initPasswordToggles) window.initPasswordToggles(document);
    loadAccount();
});
