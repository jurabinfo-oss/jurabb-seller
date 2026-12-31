// Admin Dashboard JavaScript — real backend data only (no demo fallbacks)

const ADMIN_API = () => (window.JurabAPI || null);

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function money(value) {
    return '₹' + Number(value || 0).toLocaleString('en-IN');
}

function dateText(value) {
    if (!value) return '-';
    const d = new Date(value);
    return isNaN(d.getTime()) ? String(value) : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function emptyRow(cols, message) {
    return `<tr><td colspan="${cols}" class="empty-note-cell">${escapeHtml(message)}</td></tr>`;
}

function requireAdminSession() {
    const token = localStorage.getItem('thriftloop_token');
    const role = (localStorage.getItem('thriftloop_user_type') || '').toLowerCase();
    if (!token) { window.location.href = '/admin/'; return false; }
    if (role !== 'admin') {
        if (role === 'seller') window.location.href = '/seller/dashboard/';
        else if (role === 'customer') window.location.href = '/account/';
        else window.location.href = '/admin/';
        return false;
    }
    return true;
}

async function logoutAdmin() {
    const token = localStorage.getItem('thriftloop_token');
    try {
        if (token && window.JurabAPI) {
            await window.JurabAPI.request('/api/auth/logout', { method: 'POST', headers: window.JurabAPI.authHeaders() });
        }
    } catch (e) { /* ignore */ }
    localStorage.removeItem('thriftloop_token');
    localStorage.removeItem('thriftloop_refresh_token');
    localStorage.removeItem('thriftloop_user_type');
    localStorage.removeItem('thriftloop_current_user');
    window.location.href = '/admin/';
}
window.logoutAdmin = logoutAdmin;

async function apiGet(path) {
    if (!ADMIN_API()) throw new Error('API unavailable');
    return ADMIN_API().request(path, { headers: ADMIN_API().authHeaders() });
}

function showSection(sectionName) {
    document.querySelectorAll('.content-section').forEach(s => s.classList.remove('active'));
    const target = document.getElementById(sectionName);
    if (target) target.classList.add('active');

    document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
    if (event && event.target) {
        const nav = event.target.closest('.nav-item') || event.target;
        nav.classList.add('active');
    }

    const titles = {
        overview: 'Admin Overview', users: 'User Management', sellers: 'Seller Management',
        invites: 'Seller Invites', products: 'Product Management', orders: 'Order Management'
    };
    const title = document.getElementById('sectionTitle');
    if (title) title.textContent = titles[sectionName] || sectionName;

    if (sectionName === 'invites') renderSellerInvites();
    if (sectionName === 'users') renderUsers();
    if (sectionName === 'sellers') renderSellers();
    if (sectionName === 'products') { renderProducts(); loadCategorySettings(); }
    if (sectionName === 'orders') renderOrders();
}

// ---------- Overview ----------
async function renderOverview() {
    try {
        const data = await apiGet('/api/admin/summary');
        const s = data.summary || {};
        const set = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
        set('statUsers', s.customers || 0);
        set('statSellers', s.sellers || 0);
        set('statProducts', s.active_products || 0);
        set('statRevenue', money(s.order_value));

        const orders = data.recent_orders || [];
        const orderList = document.getElementById('recentOrdersList');
        if (orderList) {
            orderList.innerHTML = orders.length
                ? orders.map(o => `
                    <div class="order-item">
                        <div class="order-info">
                            <p class="order-id">#${escapeHtml(o.order_code)}</p>
                            <p class="order-product">${escapeHtml(o.product_name || 'Product')}</p>
                            <p class="order-details">Buyer: ${escapeHtml(o.buyer_name || 'Guest')}</p>
                        </div>
                        <div class="order-status">
                            <span class="status-badge pending">${escapeHtml(o.status)}</span>
                            <p class="order-amount">${money(o.amount)}</p>
                        </div>
                    </div>`).join('')
                : '<p class="empty-note">No orders yet.</p>';
        }

        const sellers = data.new_sellers || [];
        const sellerList = document.getElementById('newSellersList');
        if (sellerList) {
            sellerList.innerHTML = sellers.length
                ? sellers.map(sp => `
                    <div class="seller-item">
                        <div class="seller-avatar-small">${escapeHtml((sp.full_name || 'S').slice(0, 2).toUpperCase())}</div>
                        <div class="seller-info-small">
                            <p class="seller-name-small">${escapeHtml(sp.full_name || 'Seller')}</p>
                            <p class="seller-email-small">${escapeHtml(sp.seller_code || '')} · Joined ${dateText(sp.created_at)}</p>
                        </div>
                        <span class="status-badge ${sp.verification_status === 'approved' ? 'active' : 'pending'}">${escapeHtml(sp.verification_status)}</span>
                    </div>`).join('')
                : '<p class="empty-note">No sellers registered yet.</p>';
        }
    } catch (e) {
        const orderList = document.getElementById('recentOrdersList');
        const sellerList = document.getElementById('newSellersList');
        if (orderList) orderList.innerHTML = '<p class="empty-note">Could not load orders. Check backend connection.</p>';
        if (sellerList) sellerList.innerHTML = '<p class="empty-note">Could not load sellers. Check backend connection.</p>';
    }
}

// ---------- Users ----------
async function renderUsers() {
    const tbody = document.getElementById('usersTableBody');
    if (!tbody) return;
    try {
        const data = await apiGet('/api/admin/users');
        const users = data.users || [];
        tbody.innerHTML = users.length
            ? users.map(u => `
                <tr>
                    <td>#${u.id}</td>
                    <td>${escapeHtml(u.email)}</td>
                    <td><span class="role-badge ${escapeHtml(u.role)}">${escapeHtml(u.role)}</span></td>
                    <td>${dateText(u.created_at)}</td>
                    <td><span class="status-badge active">Active</span></td>
                </tr>`).join('')
            : emptyRow(5, 'No users yet.');
    } catch (e) {
        tbody.innerHTML = emptyRow(5, 'Could not load users. Check backend connection.');
    }
}

// ---------- Sellers ----------
async function renderSellers() {
    const tbody = document.getElementById('sellersTableBody');
    if (!tbody) return;
    try {
        const data = await apiGet('/api/admin/sellers');
        const sellers = data.sellers || [];
        tbody.innerHTML = sellers.length
            ? sellers.map(s => `
                <tr>
                    <td>${escapeHtml(s.seller_code || ('#' + s.id))}</td>
                    <td>${escapeHtml(s.full_name || '-')}</td>
                    <td>${escapeHtml(s.city || '-')}</td>
                    <td>${s.product_count || 0}</td>
                    <td>${s.order_count || 0}</td>
                    <td><span class="status-badge ${s.verification_status === 'approved' ? 'active' : 'pending'}">${escapeHtml(s.verification_status || 'pending')}</span></td>
                </tr>`).join('')
            : emptyRow(6, 'No sellers registered yet.');
    } catch (e) {
        tbody.innerHTML = emptyRow(6, 'Could not load sellers. Check backend connection.');
    }
}

// ---------- Products ----------
async function renderProducts() {
    const tbody = document.getElementById('productsTableBody');
    if (!tbody) return;
    try {
        const data = await apiGet('/api/admin/products');
        const products = data.products || [];
        tbody.innerHTML = products.length
            ? products.map(p => `
                <tr>
                    <td>#${p.id}</td>
                    <td>${escapeHtml(p.name)}</td>
                    <td>${escapeHtml(p.seller_code || '-')}</td>
                    <td><span class="category-tag">${escapeHtml(p.category)}</span></td>
                    <td>${money(p.price)}</td>
                    <td><span class="status-badge ${p.status === 'active' ? 'active' : 'inactive'}">${escapeHtml(p.status)}</span></td>
                </tr>`).join('')
            : emptyRow(6, 'No products listed yet.');
    } catch (e) {
        tbody.innerHTML = emptyRow(6, 'Could not load products. Check backend connection.');
    }
}

// ---------- Orders ----------
function parseCustomRequest(o) {
    let cr = o.custom_request_json;
    if (!cr) return null;
    if (typeof cr === 'string') {
        try { cr = JSON.parse(cr); } catch (e) { return null; }
    }
    if (!cr || !cr.enabled) return null;
    return cr;
}

function customRequestSummary(o) {
    const cr = parseCustomRequest(o);
    if (!cr) return '<span style="color:#9C9296;">None</span>';
    const tags = (cr.tags || []).join(', ');
    const status = o.custom_request_status || 'Pending Approval';
    const fee = Number(cr.addon_fee || o.custom_request_fee || 0);
    return `
        <div style="display:flex; flex-direction:column; gap:0.25rem;">
            <span class="status-badge ${status === 'Accepted' ? 'active' : (status === 'Declined' ? 'inactive' : 'pending')}">${escapeHtml(status)}</span>
            <span style="font-size:0.78rem; color:#D8C9C2;">${escapeHtml(tags || 'Custom request')}</span>
            ${fee ? `<span style="font-size:0.75rem; color:#C6A77A;">Add-on: ${money(fee)}</span>` : ''}
        </div>`;
}

async function renderOrders() {
    const tbody = document.getElementById('ordersTableBody');
    const cards = document.getElementById('ordersCards');
    if (!tbody) return;
    try {
        const data = await apiGet('/api/orders');
        const orders = data.orders || [];
        tbody.innerHTML = orders.length
            ? orders.map(o => `
                <tr>
                    <td>#${escapeHtml(o.order_code)}</td>
                    <td>${escapeHtml(o.product_name || ('Product #' + o.product_id))}</td>
                    <td>${escapeHtml(o.seller_code || '-')}</td>
                    <td>${escapeHtml(o.buyer_name || 'Guest')}</td>
                    <td>${money(o.amount)}</td>
                    <td><span class="status-badge pending">${escapeHtml(o.status)}</span></td>
                    <td>${customRequestSummary(o)}</td>
                    <td>${dateText(o.created_at)}</td>
                </tr>`).join('')
            : emptyRow(8, 'No orders yet.');

        if (cards) {
            cards.innerHTML = orders.length ? orders.map(o => {
                const cr = parseCustomRequest(o);
                const crStatus = o.custom_request_status || 'Pending Approval';
                const tags = cr ? (cr.tags || []).join(', ') : '';
                const fee = cr ? Number(cr.addon_fee || o.custom_request_fee || 0) : 0;
                return `
                <div class="order-card-mobile">
                    <div class="order-card-top">
                        <div>
                            <p class="order-card-id">#${escapeHtml(o.order_code)}</p>
                            <p class="order-card-product">${escapeHtml(o.product_name || ('Product #' + o.product_id))}</p>
                        </div>
                        <span class="status-badge pending">${escapeHtml(o.status)}</span>
                    </div>
                    <div class="order-card-grid">
                        <div><span class="label">Seller</span><span>${escapeHtml(o.seller_code || '-')}</span></div>
                        <div><span class="label">Buyer</span><span>${escapeHtml(o.buyer_name || 'Guest')}</span></div>
                        <div><span class="label">Amount</span><span>${money(o.amount)}</span></div>
                        <div><span class="label">Date</span><span>${dateText(o.created_at)}</span></div>
                    </div>
                    <div class="order-card-cr">
                        <span class="label">Custom Request</span>
                        ${cr ? `
                            <div class="order-card-cr-row">
                                <span class="status-badge ${crStatus === 'Accepted' ? 'active' : (crStatus === 'Declined' ? 'inactive' : 'pending')}">${escapeHtml(crStatus)}</span>
                                <span class="order-card-cr-text">${escapeHtml(tags || 'Custom request')}${fee ? ` · ${money(fee)}` : ''}</span>
                            </div>
                        ` : `<span style="color:#9C9296;">None</span>`}
                    </div>
                </div>`;
            }).join('') : '<p class="empty-note">No orders yet.</p>';
        }
    } catch (e) {
        tbody.innerHTML = emptyRow(8, 'Could not load orders. Check backend connection.');
        if (cards) cards.innerHTML = '<p class="empty-note">Could not load orders. Check backend connection.</p>';
    }
}

// ---------- Seller invites ----------
function normalizeServerInvite(inv) {
    return {
        token: inv.token,
        status: inv.status || 'active',
        createdAt: inv.created_at,
        usedBy: inv.used_by_user_id || '-'
    };
}

async function generateSellerInvite() {
    if (!requireAdminSession()) return;
    try {
        await ADMIN_API().request('/api/admin/invites', {
            method: 'POST',
            headers: ADMIN_API().authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({})
        });
        await renderSellerInvites();
    } catch (e) {
        if (e.status === 401 || e.status === 403) alert('Admin session invalid. Logout and login again as Admin.');
        else alert('Could not create invite: ' + (e.message || 'backend unavailable'));
    }
}

function getSellerInviteLink(token) {
    return new URL('/pages/seller/seller-signup.html?invite=' + encodeURIComponent(token), window.location.origin).toString();
}

async function copyInviteLink(token) {
    const link = getSellerInviteLink(token);
    try {
        await navigator.clipboard.writeText(link);
        alert('Invite link copied. Share it directly with the seller.');
    } catch (e) {
        prompt('Copy this invite link:', link);
    }
}

function renderInviteRows(invites) {
    const tbody = document.getElementById('invitesTableBody');
    if (!tbody) return;
    if (!invites.length) {
        tbody.innerHTML = emptyRow(5, 'No invites yet. Generate one to share with a seller.');
        return;
    }
    tbody.innerHTML = invites.map(inv => {
        const link = getSellerInviteLink(inv.token);
        const rawStatus = (inv.status || 'pending').toLowerCase();
        const label = rawStatus === 'active' ? 'Active' : rawStatus === 'used' ? 'Used' : rawStatus === 'revoked' ? 'Revoked' : rawStatus === 'pending' ? 'Pending' : inv.status;
        const badgeClass = rawStatus === 'active' ? 'active' : rawStatus === 'pending' ? 'pending' : 'inactive';
        const status = `<span class="status-badge ${badgeClass}">${escapeHtml(label)}</span>`;
        return `
            <tr>
                <td>${dateText(inv.createdAt)}</td>
                <td>${status}</td>
                <td><input type="text" readonly value="${escapeHtml(link)}" class="invite-link-input" onclick="this.select()"></td>
                <td>${escapeHtml(inv.usedBy)}</td>
                <td><button class="btn-small btn-secondary" onclick="copyInviteLink('${escapeHtml(inv.token)}')"><i class="fas fa-copy"></i> Copy</button></td>
            </tr>`;
    }).join('');
}

async function renderSellerInvites() {
    const tbody = document.getElementById('invitesTableBody');
    if (!tbody) return;
    if (!requireAdminSession()) return;
    try {
        const data = await apiGet('/api/admin/invites');
        renderInviteRows((data.invites || []).map(normalizeServerInvite));
    } catch (e) {
        if (e.status === 401 || e.status === 403) {
            tbody.innerHTML = emptyRow(5, 'Admin session expired. Logout and login again as Admin.');
        } else {
            tbody.innerHTML = emptyRow(5, 'Could not load invites. Check backend connection.');
        }
    }
}

// Initialize dashboard with real data
document.addEventListener('DOMContentLoaded', async function () {
    if (!requireAdminSession()) return;
    try {
        const data = await apiGet('/api/auth/me');
        const name = document.getElementById('adminName');
        if (name && data.user) name.textContent = data.user.name || data.user.email || 'Admin';
    } catch (e) { /* keep default label */ }
    renderOverview();
    renderSellerInvites();
});


function toggleSidebar(force) {
    const sidebar = document.querySelector('.sidebar');
    const overlay = document.getElementById('sidebarOverlay');
    if (!sidebar) return;
    const open = typeof force === 'boolean' ? force : !sidebar.classList.contains('open');
    sidebar.classList.toggle('open', open);
    if (overlay) overlay.classList.toggle('active', open);
}
window.toggleSidebar = toggleSidebar;

// ---------- Catalog category settings ----------
const DEFAULT_CATEGORY_SETTINGS = {
    categories: {
        socks: { label: 'Socks', enabled: true, locked: false, order: 1 },
        'curated-pairs': { label: 'Curated Pairs', enabled: true, locked: false, order: 2 },
        essentials: { label: 'Essentials', enabled: false, locked: true, order: 3 },
        'private-drops': { label: 'Private Drops', enabled: false, locked: true, order: 4 }
    },
    defaultCategory: 'socks'
};

let categorySettings = JSON.parse(JSON.stringify(DEFAULT_CATEGORY_SETTINGS));

async function loadCategorySettings() {
    const container = document.getElementById('categorySettingsList');
    if (!container) return;
    try {
        const data = await apiGet('/api/site-settings');
        if (data && data.settings) categorySettings = data.settings;
    } catch (e) {
        // keep defaults
    }
    renderCategorySettings();
}

function renderCategorySettings() {
    const container = document.getElementById('categorySettingsList');
    if (!container) return;
    const cats = categorySettings.categories || {};
    const rows = Object.keys(cats).sort((a,b) => (cats[a].order||0)-(cats[b].order||0)).map(key => {
        const c = cats[key];
        const locked = !!c.locked;
        const enabled = !!c.enabled;
        return `
            <label style="display:flex; align-items:center; justify-content:space-between; gap:1rem; padding:0.85rem 1rem; border:1px solid rgba(255,255,255,0.08); border-radius:12px; background:rgba(255,255,255,0.02);">
                <div>
                    <div style="font-weight:600; color:#F2ECE8;">${escapeHtml(c.label || key)} ${locked ? '<span style="color:#C6A77A; font-size:0.78rem; margin-left:0.4rem;">(Locked / Coming Soon)</span>' : ''}</div>
                    <div style="color:#9C9296; font-size:0.8rem; margin-top:0.2rem;">${escapeHtml(key)}${key === 'socks' ? ' · Socks-first default' : ''}</div>
                </div>
                <div style="display:flex; align-items:center; gap:0.8rem;">
                    <span style="font-size:0.8rem; color:#9C9296;">${locked ? 'Locked' : (enabled ? 'Enabled' : 'Hidden')}</span>
                    <input type="checkbox" ${enabled ? 'checked' : ''} ${locked ? 'disabled' : ''} onchange="toggleCategorySetting('${escapeHtml(key)}', this.checked)" style="width:18px; height:18px; accent-color:#C6A77A;">
                </div>
            </label>`;
    });
    container.innerHTML = rows.join('') || '<p class="empty-note">No categories configured.</p>';
}

function toggleCategorySetting(key, enabled) {
    if (!categorySettings.categories) categorySettings.categories = {};
    if (!categorySettings.categories[key]) return;
    categorySettings.categories[key].enabled = !!enabled;
    renderCategorySettings();
}

async function saveCategorySettings() {
    if (!ADMIN_API()) { alert('API unavailable.'); return; }
    const btn = document.getElementById('saveCategorySettingsBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
    try {
        const data = await ADMIN_API().request('/api/admin/site-settings', {
            method: 'POST',
            headers: ADMIN_API().authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ settings: categorySettings })
        });
        if (data && data.settings) categorySettings = data.settings;
        renderCategorySettings();
        alert('Category settings saved.');
    } catch (e) {
        alert('Could not save category settings: ' + (e.message || 'please try again'));
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Save Category Settings'; }
    }
}
