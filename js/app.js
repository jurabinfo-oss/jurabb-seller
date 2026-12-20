// Jurab storefront — real backend data only (no generated/demo products)

const NO_IMAGE = 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="100%" height="100%" fill="#1C181A"/><text x="50%" y="50%" fill="#C6A77A" font-family="Georgia,serif" font-size="22" text-anchor="middle" dominant-baseline="middle">No image yet</text></svg>'
).replace(/'/g, '%27');

const CATEGORY_LABELS = {
    'all': 'All',
    'socks': 'Socks',
    'curated-pairs': 'Curated Pairs',
    'essentials': 'Essentials',
    'private-drops': 'Private Drops',
    'panties': 'Essentials',
    'bra': 'Essentials',
    'underwear': 'Essentials'
};

let products = [];
let cart = [];
let currentFilter = 'socks';
let siteSettings = null;

const apiBase = () => (window.JurabAPI && window.JurabAPI.base) || '';

function imageUrl(path) {
    if (!path) return NO_IMAGE;
    if (path.startsWith('http') || path.startsWith('data:')) return path;
    return apiBase() + path;
}

function money(value) {
    return '₹' + Number(value || 0).toLocaleString('en-IN');
}

function escapeAttr(value) {
    return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

document.addEventListener('DOMContentLoaded', function () {
    setupMobileMenu();
    syncAuthButton();
    setupAgeGate();
    setupVisuals();
    setupShopControls();
    loadStorefront();
});

function syncAuthButton() {
    const btn = document.querySelector('.btn-login');
    if (!btn) return;
    const token = localStorage.getItem('thriftloop_token');
    const role = localStorage.getItem('thriftloop_user_type');
    if (token && role) {
        btn.textContent = 'Dashboard';
        btn.title = 'Go to your dashboard';
    }
}

function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function setupVisuals() {
    setupIntroVeil();
    setupHeaderScroll();
    setupHeroReveal();
    setupHeroParticles();
    setupScrollReveal();
    setupCursorGlow();
}

function setupIntroVeil() {
    const veil = document.getElementById('introVeil');
    if (!veil) return;
    if (prefersReducedMotion()) { veil.classList.add('done'); return; }
    requestAnimationFrame(() => {
        veil.classList.add('open');
        setTimeout(() => veil.classList.add('done'), 1900);
    });
}

function setupHeaderScroll() {
    const header = document.querySelector('.header');
    if (!header) return;
    const onScroll = () => header.classList.toggle('scrolled', window.scrollY > 20);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
}

function setupHeroReveal() {
    const words = Array.from(document.querySelectorAll('.hero-word'));
    const items = Array.from(document.querySelectorAll('.hero-kicker, .hero-subtitle, .hero-buttons, .hero-trust'));
    if (prefersReducedMotion()) {
        words.forEach(w => w.classList.add('revealed'));
        items.forEach(el => { el.style.opacity = '1'; el.style.transform = 'none'; });
        return;
    }
    words.forEach((word, i) => {
        setTimeout(() => word.classList.add('revealed'), 500 + i * 180);
    });
    items.forEach((el, i) => {
        setTimeout(() => {
            el.style.transition = 'opacity 0.9s ease, transform 0.9s cubic-bezier(0.16,1,0.3,1)';
            el.style.opacity = '1';
            el.style.transform = 'translateY(0)';
        }, 1100 + i * 180);
    });
}

function setupHeroParticles() {
    const canvas = document.getElementById('heroParticles');
    if (!canvas || prefersReducedMotion()) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    let w = 0, h = 0, dpr = Math.min(window.devicePixelRatio || 1, 2), particles = [], raf;
    const count = () => Math.min(42, Math.max(22, Math.floor(window.innerWidth / 28)));

    function resize() {
        w = canvas.clientWidth; h = canvas.clientHeight;
        canvas.width = Math.floor(w * dpr); canvas.height = Math.floor(h * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    function makeParticle() {
        return {
            x: Math.random() * w,
            y: Math.random() * h,
            r: 0.6 + Math.random() * 2.2,
            a: 0.08 + Math.random() * 0.22,
            vx: (Math.random() - 0.5) * 0.18,
            vy: -0.05 - Math.random() * 0.18,
            phase: Math.random() * Math.PI * 2
        };
    }
    function init() {
        resize();
        particles = Array.from({ length: count() }, makeParticle);
    }
    function draw(t) {
        ctx.clearRect(0, 0, w, h);
        for (const p of particles) {
            p.x += p.vx + Math.sin(t * 0.00025 + p.phase) * 0.08;
            p.y += p.vy;
            p.phase += 0.002;
            if (p.y < -10) { p.y = h + 10; p.x = Math.random() * w; }
            if (p.x < -10) p.x = w + 10;
            if (p.x > w + 10) p.x = -10;
            ctx.beginPath();
            ctx.fillStyle = `rgba(244, 199, 207, ${p.a})`;
            ctx.shadowColor = 'rgba(255, 140, 170, 0.35)';
            ctx.shadowBlur = 10;
            ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
            ctx.fill();
        }
        raf = requestAnimationFrame(draw);
    }
    init();
    raf = requestAnimationFrame(draw);
    window.addEventListener('resize', () => { resize(); }, { passive: true });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden && raf) { cancelAnimationFrame(raf); raf = null; }
        else if (!document.hidden && !raf) { raf = requestAnimationFrame(draw); }
    });
}

function setupScrollReveal() {
    const targets = [
        ...document.querySelectorAll('.category-card'),
        ...document.querySelectorAll('.section-head'),
        ...document.querySelectorAll('.products-header'),
        ...document.querySelectorAll('.stock-note'),
        ...document.querySelectorAll('.footer-inner')
    ];
    targets.forEach(el => el.classList.add('reveal-on-scroll'));
    if (prefersReducedMotion()) {
        targets.forEach(el => el.classList.add('is-visible'));
        return;
    }
    const obs = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                entry.target.classList.add('is-visible');
                obs.unobserve(entry.target);
            }
        });
    }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
    targets.forEach(el => obs.observe(el));
}

function setupCursorGlow() {
    const glow = document.getElementById('cursorGlow');
    if (!glow) return;
    const finePointer = window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
    if (!finePointer || prefersReducedMotion()) return;
    let x = 0, y = 0, tx = 0, ty = 0, raf = null;
    function loop() {
        tx += (x - tx) * 0.12;
        ty += (y - ty) * 0.12;
        glow.style.left = tx + 'px';
        glow.style.top = ty + 'px';
        raf = requestAnimationFrame(loop);
    }
    window.addEventListener('mousemove', (e) => {
        x = e.clientX; y = e.clientY;
        glow.classList.add('visible');
        if (!raf) raf = requestAnimationFrame(loop);
    }, { passive: true });
    window.addEventListener('mouseleave', () => glow.classList.remove('visible'));
}

function setupAgeGate() {
    const modal = document.getElementById('ageGateModal');
    if (!modal) return;
    const accepted = localStorage.getItem('jurab_age_confirmed') === '1';
    if (accepted) {
        modal.classList.remove('active');
        modal.setAttribute('aria-hidden', 'true');
        return;
    }
    modal.classList.add('active');
    modal.setAttribute('aria-hidden', 'false');
    document.body.classList.add('gate-open');
    const enter = document.getElementById('ageGateEnter');
    const leave = document.getElementById('ageGateLeave');
    if (enter) enter.addEventListener('click', () => {
        localStorage.setItem('jurab_age_confirmed', '1');
        modal.classList.remove('active');
        modal.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('gate-open');
    });
    if (leave) leave.addEventListener('click', () => {
        window.location.href = 'https://www.google.com';
    });
}

async function loadStorefront() {
    renderSkeletonCards();
    await loadSiteSettings();
    await loadProducts();
}

async function loadSiteSettings() {
    try {
        const data = await JurabAPI.request('/api/site-settings');
        siteSettings = data.settings || null;
    } catch (e) {
        siteSettings = null;
    }
    applySiteSettings();
}

function categoryConfig(key) {
    const cats = (siteSettings && siteSettings.categories) || {};
    return cats[key] || null;
}

function isCategoryEnabled(key) {
    if (key === 'all') return true;
    const cfg = categoryConfig(key);
    if (!cfg) return key === 'socks'; // socks-first fallback
    if (cfg.locked) return false;
    return !!cfg.enabled;
}

function applySiteSettings() {
    const defaultCat = (siteSettings && siteSettings.defaultCategory) || 'socks';
    if (!isCategoryEnabled(currentFilter)) {
        currentFilter = isCategoryEnabled(defaultCat) ? defaultCat : 'socks';
    }

    document.querySelectorAll('[data-filter]').forEach(tab => {
        const key = tab.getAttribute('data-filter');
        const cfg = categoryConfig(key);
        const enabled = isCategoryEnabled(key);
        const locked = !!(cfg && cfg.locked);
        tab.style.display = (key === 'all' || enabled || locked) ? '' : 'none';
        tab.classList.toggle('is-locked', locked || (!enabled && key !== 'all'));
        tab.setAttribute('aria-disabled', (locked || (!enabled && key !== 'all')) ? 'true' : 'false');
        tab.classList.toggle('active', key === currentFilter);
    });

    document.querySelectorAll('[data-category-card]').forEach(card => {
        const key = card.getAttribute('data-category-card');
        const cfg = categoryConfig(key);
        const enabled = isCategoryEnabled(key);
        const locked = !!(cfg && cfg.locked);
        card.style.display = (enabled || locked) ? '' : 'none';
        card.classList.toggle('is-locked', locked || !enabled);
        card.setAttribute('aria-disabled', (locked || !enabled) ? 'true' : 'false');
        if (locked || !enabled) {
            card.onclick = null;
        } else {
            card.onclick = () => filterProducts(key);
        }
    });
}

function renderSkeletonCards(count = 4) {
    const grid = document.getElementById('productsGrid');
    if (!grid) return;
    grid.innerHTML = Array.from({ length: count }).map(() => `
        <div class="product-card skeleton-card" aria-hidden="true">
            <div class="product-media skeleton-block"></div>
            <div class="product-info">
                <div class="skeleton-line skeleton-line-sm"></div>
                <div class="skeleton-line"></div>
                <div class="skeleton-line skeleton-line-price"></div>
                <div class="skeleton-line skeleton-line-sm"></div>
            </div>
        </div>`).join('');
}

async function loadProducts() {
    const grid = document.getElementById('productsGrid');
    if (grid) renderSkeletonCards();
    try {
        const data = await JurabAPI.request('/api/products');
        products = (data.products || []).filter(p => (p.status || 'active') === 'active');
        displayProducts();
    } catch (e) {
        products = [];
        if (grid) grid.innerHTML = '<p class="empty-products">Could not load products. Please try again later.</p>';
    }
}

function getWishlist() {
    try { return JSON.parse(localStorage.getItem('jurab_wishlist') || '[]'); } catch (e) { return []; }
}
function saveWishlist(items) { localStorage.setItem('jurab_wishlist', JSON.stringify(items)); }
function isWishlisted(id) { return getWishlist().includes(String(id)); }
function toggleWishlist(productId, ev) {
    if (ev) ev.stopPropagation();
    const id = String(productId);
    const items = getWishlist();
    const idx = items.indexOf(id);
    if (idx >= 0) items.splice(idx, 1); else items.push(id);
    saveWishlist(items);
    updateWishlistCount();
    displayProducts();
    renderWishlistDrawer();
}
function updateWishlistCount() {
    const el = document.getElementById('wishlistCount');
    if (el) el.textContent = String(getWishlist().length);
}
function renderWishlistDrawer() {
    const el = document.getElementById('wishlistItems');
    if (!el) return;
    const ids = getWishlist();
    const items = products.filter(p => ids.includes(String(p.id)));
    if (!items.length) { el.innerHTML = '<p class="empty-note">Your wishlist is empty.</p>'; return; }
    el.innerHTML = items.map(product => `
        <div class="cart-item">
            <img src="${escapeAttr(imageUrl(product.image_path || product.image))}" alt="${escapeAttr(product.name)}" data-fallback="${NO_IMAGE}" onerror="this.onerror=null;this.src=this.dataset.fallback">
            <div class="cart-item-info">
                <div class="cart-item-name">${escapeAttr(product.name)}</div>
                <div class="cart-item-price">${money(product.price)}</div>
                <button class="remove-item" onclick="toggleWishlist('${product.id}')">Remove</button>
            </div>
        </div>`).join('');
}
function toggleWishlistDrawer() {
    const drawer = document.getElementById('wishlistSidebar');
    const overlay = document.getElementById('wishlistOverlay');
    if (drawer) drawer.classList.toggle('active');
    if (overlay) overlay.classList.toggle('active');
    renderWishlistDrawer();
}

function displayLabel(category) {
    const map = { socks: 'Socks', 'curated-pairs': 'Curated Pairs', essentials: 'Essentials', 'private-drops': 'Private Drops', all: 'All' };
    return map[category] || CATEGORY_LABELS[category] || category || 'Item';
}

function getFilteredProducts() {
    let list = products.slice();
    if (currentFilter && currentFilter !== 'all') {
        list = list.filter(p => (p.category || '').toLowerCase() === currentFilter);
    }
    const q = (document.getElementById('productSearch')?.value || '').trim().toLowerCase();
    if (q) {
        list = list.filter(p => `${p.name || ''} ${p.category || ''} ${(p.seller && p.seller.seller_code) || ''}`.toLowerCase().includes(q));
    }
    const maxPrice = Number(document.getElementById('priceRange')?.value || 5000);
    list = list.filter(p => Number(p.price || 0) <= maxPrice);
    const rating = (document.querySelector('input[name="ratingFilter"]:checked')?.value || 'all');
    if (rating === 'verified') {
        list = list.filter(p => (p.seller && p.seller.verification_status) === 'approved');
    }
    const sort = document.getElementById('sortSelect')?.value || 'featured';
    if (sort === 'newest') list.sort((a,b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    if (sort === 'price-low') list.sort((a,b) => Number(a.price||0) - Number(b.price||0));
    if (sort === 'price-high') list.sort((a,b) => Number(b.price||0) - Number(a.price||0));
    if (sort === 'featured' && (currentFilter === 'all' || !currentFilter)) {
        list.sort((a, b) => {
            const as = (a.category || '').toLowerCase() === 'socks' ? 0 : 1;
            const bs = (b.category || '').toLowerCase() === 'socks' ? 0 : 1;
            return as - bs;
        });
    }
    return list;
}

function displayProducts() {
    const grid = document.getElementById('productsGrid');
    if (!grid) return;
    const list = getFilteredProducts();
    const countEl = document.getElementById('resultCount');
    if (countEl) countEl.textContent = String(list.length);

    if (!list.length) {
        const label = displayLabel(currentFilter);
        grid.innerHTML = `<p class="empty-products">No ${escapeAttr(label.toLowerCase())} items match these filters.</p>`;
        return;
    }

    grid.innerHTML = list.map((product, index) => {
        const category = (product.category || '').toLowerCase();
        const categoryLabel = displayLabel(category);
        const wished = isWishlisted(product.id);
        const tag = category === 'socks' ? 'Popular' : 'New';
        const dots = ['#1c1517', '#d8c2b2', '#6b1230'].map(c => `<span class="dot" style="--dot:${c}"></span>`).join('');
        return `
        <article class="product-card" onclick="viewProduct(${product.id})">
            <div class="product-media">
                <img src="${escapeAttr(imageUrl(product.image_path || product.image))}" alt="${escapeAttr(product.name)}" class="product-image" loading="lazy" data-fallback="${NO_IMAGE}" onerror="this.onerror=null;this.src=this.dataset.fallback">
                <span class="product-tag">${tag}</span>
                <button class="wishlist-toggle ${wished ? 'active' : ''}" aria-label="Save to wishlist" onclick="toggleWishlist('${product.id}', event)">
                    <i class="${wished ? 'ph-fill' : 'ph'} ph-heart"></i>
                </button>
            </div>
            <div class="product-info">
                <div class="product-meta-row">
                    <h3 class="product-name">${escapeAttr(product.name)}</h3>
                    <p class="product-price">${money(product.price)}</p>
                </div>
                <div class="product-swatches" aria-hidden="true">${dots}</div>
                <button class="btn-add-cart" onclick="event.stopPropagation(); addToCart(${product.id})">Add to bag</button>
            </div>
        </article>`;
    }).join('');
}

function filterProducts(category) {
    const key = (category || 'all').toLowerCase();
    if (key !== 'all' && !isCategoryEnabled(key)) {
        return; // locked/disabled
    }
    currentFilter = key;
    document.querySelectorAll('[data-filter]').forEach(tab => {
        tab.classList.toggle('active', tab.getAttribute('data-filter') === currentFilter);
    });
    // sync sidebar radios
    document.querySelectorAll('input[name="categoryFilter"]').forEach(r => { r.checked = r.value === currentFilter; });
    // sync pills
    document.querySelectorAll('.pill[data-filter]').forEach(p => { p.classList.toggle('active', p.getAttribute('data-filter') === currentFilter); });
    displayProducts();
    const productsSection = document.getElementById('products');
    if (productsSection && window.event && window.event.type === 'click') {
        const y = productsSection.getBoundingClientRect().top + window.scrollY - 100;
        window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
    }
}

function addToCart(productId) {
    const product = products.find(p => p.id === productId);
    if (!product) return;
    const existing = cart.find(item => item.id === productId);
    if (existing) existing.quantity += 1;
    else cart.push({ ...product, quantity: 1 });
    animateAddToBag();
    updateCart();
    toggleCart();
}

function animateAddToBag(sourceEvent) {
    const btn = (sourceEvent && sourceEvent.target && sourceEvent.target.closest('.btn-add-cart')) || (window.event && window.event.target && window.event.target.closest('.btn-add-cart'));
    if (!btn || prefersReducedMotion()) return;
    btn.classList.remove('just-added');
    // force reflow
    void btn.offsetWidth;
    btn.classList.add('just-added');
    const rect = btn.getBoundingClientRect();
    const originX = rect.left + rect.width / 2;
    const originY = rect.top + rect.height / 2;
    for (let i = 0; i < 10; i++) {
        const p = document.createElement('span');
        p.className = 'bag-burst';
        const angle = (Math.PI * 2 * i) / 10;
        const dist = 18 + Math.random() * 26;
        p.style.left = originX + 'px';
        p.style.top = originY + 'px';
        p.style.setProperty('--bx', Math.cos(angle) * dist + 'px');
        p.style.setProperty('--by', Math.sin(angle) * dist + 'px');
        p.style.background = i % 2 === 0 ? '#ff4f86' : '#f4c7cf';
        document.body.appendChild(p);
        setTimeout(() => p.remove(), 800);
    }
}

function updateCart() {
    const items = document.getElementById('cartItems');
    const count = document.querySelector('.cart-count');
    const total = document.getElementById('cartTotal');
    if (!items) return;

    items.innerHTML = cart.length ? cart.map(item => `
        <div class="cart-item">
            <img src="${escapeAttr(imageUrl(item.image_path || item.image))}" alt="${escapeAttr(item.name)}" data-fallback="${NO_IMAGE}" onerror="this.onerror=null;this.src=this.dataset.fallback">
            <div class="cart-item-info">
                <div class="cart-item-name">${escapeAttr(item.name)}</div>
                <div class="cart-item-price">${money(item.price)} x ${item.quantity}</div>
                <button class="remove-item" onclick="removeFromCart(${item.id})"><i class="fas fa-trash"></i> Remove</button>
            </div>
        </div>`).join('') : '<p class="empty-note">Your bag is empty.</p>';

    if (count) count.textContent = cart.reduce((n, item) => n + item.quantity, 0);
    if (total) total.textContent = money(cart.reduce((n, item) => n + item.price * item.quantity, 0));
}

function removeFromCart(productId) {
    cart = cart.filter(item => item.id !== productId);
    updateCart();
}

function toggleCart() {
    const sidebar = document.getElementById('cartSidebar');
    const overlay = document.getElementById('cartOverlay');
    if (sidebar) sidebar.classList.toggle('active');
    if (overlay) overlay.classList.toggle('active');
}

function currentUser() {
    try {
        return JSON.parse(localStorage.getItem('thriftloop_current_user') || 'null') || {};
    } catch (e) {
        return {};
    }
}

function checkoutTotal() {
    return cart.reduce((n, item) => n + Number(item.price || 0) * item.quantity, 0);
}

function renderCheckoutSummary() {
    const summary = document.getElementById('checkoutSummary');
    if (!summary) return;
    summary.innerHTML = `
        <h4>Order summary</h4>
        ${cart.map(item => `
            <div class="checkout-line">
                <span>${escapeAttr(item.name)} × ${item.quantity}</span>
                <strong>${money(Number(item.price || 0) * item.quantity)}</strong>
            </div>`).join('')}
        <div class="checkout-line checkout-total">
            <span>Total to pay</span>
            <strong>${money(checkoutTotal())}</strong>
        </div>`;
}

function checkout() {
    if (!cart.length) {
        alert('Your bag is empty!');
        return;
    }
    if (!localStorage.getItem('thriftloop_token') || localStorage.getItem('thriftloop_user_type') !== 'customer') {
        alert('Please login as a buyer before placing an order.');
        openLoginModal();
        return;
    }

    const user = currentUser();
    const phone = document.getElementById('checkoutPhone');
    if (phone && !phone.value && user.phone) phone.value = user.phone;
    renderCheckoutSummary();
    toggleCart();
    const modal = document.getElementById('checkoutModal');
    if (modal) modal.classList.add('active');
}

function closeCheckoutModal() {
    const modal = document.getElementById('checkoutModal');
    if (modal) modal.classList.remove('active');
}

function loadRazorpayScript() {
    return new Promise((resolve) => {
        if (window.Razorpay) return resolve(true);
        const existing = document.querySelector('script[src*="checkout.razorpay.com"]');
        if (existing) {
            existing.addEventListener('load', () => resolve(!!window.Razorpay));
            existing.addEventListener('error', () => resolve(false));
            return;
        }
        const script = document.createElement('script');
        script.src = 'https://checkout.razorpay.com/v1/checkout.js';
        script.onload = () => resolve(!!window.Razorpay);
        script.onerror = () => resolve(false);
        document.head.appendChild(script);
    });
}

function openRazorpayCheckout(payment, contactOverride) {
    return new Promise(async (resolve, reject) => {
        const loaded = await loadRazorpayScript();
        if (!loaded) {
            reject(new Error('Could not load the secure payment window. Please check your connection and try again.'));
            return;
        }
        const user = currentUser();
        const checkoutPhone = document.getElementById('checkoutPhone');
        const rzp = new window.Razorpay({
            key: payment.key_id,
            amount: payment.amount,
            currency: payment.currency || 'INR',
            name: 'Jurab',
            description: 'Thrift order payment',
            order_id: payment.order_id,
            prefill: {
                name: user.name || user.fullName || '',
                email: user.email || '',
                contact: contactOverride || (checkoutPhone ? checkoutPhone.value : '') || user.phone || ''
            },
            notes: { checkout_ref: payment.checkout_ref || '' },
            theme: { color: '#8A244B' },
            handler: function (response) {
                resolve(response);
            },
            modal: {
                ondismiss: function () {
                    reject(new Error('Payment window closed before payment was completed.'));
                }
            }
        });
        rzp.on('payment.failed', function (response) {
            reject(new Error((response.error && response.error.description) || 'Payment failed.'));
        });
        rzp.open();
    });
}

async function submitCheckout(e) {
    e.preventDefault();
    if (!cart.length) {
        alert('Your bag is empty!');
        closeCheckoutModal();
        return;
    }
    const address = document.getElementById('checkoutAddress').value.trim();
    const phone = document.getElementById('checkoutPhone').value.trim();
    const time = document.getElementById('checkoutTime').value;
    const note = document.getElementById('checkoutNote').value.trim();
    if (!address) { alert('Please enter your delivery address'); return; }
    if (!phone) { alert('Please enter your mobile number'); return; }

    const button = document.getElementById('checkoutSubmitBtn');
    const oldLabel = button ? button.innerHTML : '';
    if (button) {
        button.disabled = true;
        button.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Creating order...';
    }

    try {
        const data = await JurabAPI.request('/api/checkout/create', {
            method: 'POST',
            headers: JurabAPI.authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
                items: cart.map(item => ({ product_id: item.id, quantity: item.quantity })),
                buyer_delivery_address: address,
                buyer_phone: phone,
                preferred_delivery_time: time,
                note: note
            })
        });

        if (data.payment && data.payment.provider === 'razorpay') {
            if (button) button.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Waiting for payment...';
            let result;
            try {
                result = await openRazorpayCheckout(data.payment);
            } catch (paymentError) {
                // The customer closed the payment window or payment failed. Release
                // the reserved item so it is not stuck as sold.
                try {
                    await JurabAPI.request('/api/checkout/cancel', {
                        method: 'POST',
                        headers: JurabAPI.authHeaders({ 'Content-Type': 'application/json' }),
                        body: JSON.stringify({ checkout_ref: data.checkout_ref })
                    });
                } catch (cancelError) { /* best effort */ }
                throw paymentError;
            }
            await JurabAPI.request('/api/checkout/verify', {
                method: 'POST',
                headers: JurabAPI.authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({
                    checkout_ref: data.checkout_ref,
                    razorpay_order_id: result.razorpay_order_id,
                    razorpay_payment_id: result.razorpay_payment_id,
                    razorpay_signature: result.razorpay_signature
                })
            });
            alert('Payment successful! Your order is confirmed. The seller will hand the parcel to Jurab and we will deliver it to your address.');
        } else {
            alert('Order placed successfully! Payment is cash on delivery. The seller will hand the parcel to Jurab and we will deliver it to your address.');
        }

        cart = [];
        updateCart();
        closeCheckoutModal();
        document.getElementById('checkoutForm').reset();
    } catch (err) {
        alert('Could not complete checkout: ' + (err.message || 'please try again'));
    } finally {
        if (button) {
            button.disabled = false;
            button.innerHTML = oldLabel || '<i class="fas fa-lock"></i> Pay &amp; Place Order';
        }
    }
}

function viewProduct(productId) {
    localStorage.setItem('thriftloop_view_product_id', String(productId));
    window.location.href = 'pages/product-detail.html';
}

function setupMobileMenu() {
    const hamburger = document.querySelector('.hamburger');
    const navMenu = document.querySelector('.nav-menu');
    if (hamburger && navMenu) {
        hamburger.addEventListener('click', () => {
            const isOpen = navMenu.classList.toggle('active');
            hamburger.classList.toggle('active', isOpen);
            hamburger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        });
    }
    document.querySelectorAll('.nav-link').forEach(n => n.addEventListener('click', () => {
        if (hamburger) {
            hamburger.classList.remove('active');
            hamburger.setAttribute('aria-expanded', 'false');
        }
        if (navMenu) navMenu.classList.remove('active');
    }));
}

// ---------- Login ----------
function openLoginModal() {
    const token = localStorage.getItem('thriftloop_token');
    const role = localStorage.getItem('thriftloop_user_type');
    if (token && role) {
        redirectAfterLogin(role);
        return;
    }
    const modal = document.getElementById('loginModal');
    if (modal) modal.classList.add('active');
}

function closeLoginModal() {
    const modal = document.getElementById('loginModal');
    if (modal) modal.classList.remove('active');
}

function switchLoginTab(type) {
    const hidden = document.getElementById('loginType');
    if (hidden) hidden.value = type;
    document.querySelectorAll('.login-tab').forEach(tab => {
        tab.classList.toggle('active', tab.textContent.trim().toLowerCase() === type);
    });
    const hint = document.getElementById('signupHint');
    if (hint) hint.style.display = type === 'customer' ? 'block' : 'none';
}

function normalizeSellerUser(apiUser) {
    const sp = apiUser.seller_profile || {};
    const photo = sp.photo_path ? imageUrl(sp.photo_path) : null;
    return {
        id: sp.seller_code || ('SELL-' + apiUser.id),
        email: apiUser.email,
        fullName: sp.full_name || apiUser.name || '',
        displayName: sp.full_name || apiUser.name || 'Seller',
        phone: sp.phone || '',
        city: sp.city || '',
        nationality: sp.nationality || '',
        handoverAddress: sp.handover_address || '',
        pfpChoice: photo ? 'upload' : 'none',
        pfpImage: photo,
        role: 'seller',
        verificationStatus: sp.verification_status || 'pending',
        createdAt: sp.created_at || apiUser.created_at
    };
}

function storeApiSession(data) {
    if (data && data.token) localStorage.setItem('thriftloop_token', data.token);
    if (data && data.user) {
        const toStore = data.user.role === 'seller' ? normalizeSellerUser(data.user) : data.user;
        localStorage.setItem('thriftloop_current_user', JSON.stringify(toStore));
    }
}

function redirectAfterLogin(type) {
    const role = (type || '').toLowerCase();
    if (role === 'seller') window.location.href = 'pages/seller/seller.html';
    else if (role === 'admin') window.location.href = 'pages/admin/admin.html';
    else window.location.href = 'pages/customer/customer.html';
}

async function handleLogin(e) {
    e.preventDefault();
    const type = document.getElementById('loginType').value;
    const emailInput = document.getElementById('loginEmail');
    const passwordInput = document.getElementById('loginPassword');
    const email = emailInput ? emailInput.value.trim() : '';
    const password = passwordInput ? passwordInput.value : '';

    if (!window.JurabAPI) {
        alert('Backend connection is not configured. Please try again later.');
        return;
    }

    try {
        const data = await JurabAPI.request('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password, role: type })
        });
        closeLoginModal();
        storeApiSession(data);
        const role = (data && data.user && data.user.role) ? data.user.role : type;
        localStorage.setItem('thriftloop_user_type', role);
        redirectAfterLogin(role);
    } catch (err) {
        if (err.status) alert('Invalid ' + type + ' credentials. Check your email and password.');
        else alert('Backend unavailable. Please try again later.');
        openLoginModal();
        switchLoginTab(type);
        if (emailInput) emailInput.value = email;
    }
}

function openCustomerSignup() {
    closeLoginModal();
    const modal = document.getElementById('signupModal');
    if (modal) modal.classList.add('active');
    if (window.initPasswordToggles) window.initPasswordToggles(document.getElementById('signupModal'));
}

function closeSignupModal() {
    const modal = document.getElementById('signupModal');
    if (modal) modal.classList.remove('active');
}

async function submitCustomerSignup(e) {
    e.preventDefault();
    const name = document.getElementById('signupName').value.trim();
    const email = document.getElementById('signupEmail').value.trim();
    const phone = document.getElementById('signupPhone').value.trim();
    const password = document.getElementById('signupPassword').value;

    if (!name || !email || !phone || !password) {
        alert('Please fill all fields.');
        return;
    }
    if (password.length < 6) {
        alert('Password must be at least 6 characters.');
        return;
    }

    try {
        const data = await JurabAPI.request('/api/auth/register-customer', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password, name, phone })
        });
        storeApiSession(data);
        localStorage.setItem('thriftloop_user_type', 'customer');
        closeSignupModal();
        alert('Buyer account created! You are now logged in.');
        window.location.href = 'pages/customer/customer.html';
    } catch (err) {
        if (err.status) alert('Could not create account: ' + (err.message || 'email may already be used'));
        else alert('Backend unavailable. Please try again later.');
    }
}

document.addEventListener('click', (e) => {
    ['loginModal', 'signupModal', 'checkoutModal'].forEach(id => {
        const modal = document.getElementById(id);
        if (modal && e.target === modal) modal.classList.remove('active');
    });
});

function setupShopControls() {
    updateWishlistCount();
    setupRevealOnScroll();
    const search = document.getElementById('productSearch');
    if (search) search.addEventListener('input', () => displayProducts());
    const sort = document.getElementById('sortSelect');
    if (sort) sort.addEventListener('change', () => displayProducts());
    const price = document.getElementById('priceRange');
    const priceValue = document.getElementById('priceValue');
    if (price) {
        const syncPrice = () => { if (priceValue) priceValue.textContent = `Up to ${money(price.value)}`; displayProducts(); };
        price.addEventListener('input', syncPrice);
        syncPrice();
    }
    document.querySelectorAll('input[name="categoryFilter"]').forEach(r => {
        r.addEventListener('change', () => { if (r.checked) filterProducts(r.value); });
    });
    document.querySelectorAll('input[name="ratingFilter"]').forEach(r => {
        r.addEventListener('change', () => displayProducts());
    });
    document.querySelectorAll('.size-btn').forEach(btn => {
        btn.addEventListener('click', () => btn.classList.toggle('active'));
    });
    document.querySelectorAll('.color-swatch').forEach(btn => {
        btn.addEventListener('click', () => btn.classList.toggle('active'));
    });
    const clear = document.getElementById('clearFiltersBtn');
    if (clear) clear.addEventListener('click', () => {
        const s = document.getElementById('productSearch'); if (s) s.value = '';
        const sortEl = document.getElementById('sortSelect'); if (sortEl) sortEl.value = 'featured';
        const pr = document.getElementById('priceRange'); if (pr) pr.value = 5000;
        const pv = document.getElementById('priceValue'); if (pv) pv.textContent = 'Up to ₹5,000';
        document.querySelectorAll('input[name="categoryFilter"]').forEach(r => { r.checked = r.value === 'all'; });
        document.querySelectorAll('input[name="ratingFilter"]').forEach(r => { r.checked = r.value === 'all'; });
        document.querySelectorAll('.size-btn.active,.color-swatch.active').forEach(el => el.classList.remove('active'));
        filterProducts('all');
    });
    document.querySelectorAll('[data-nav-filter]').forEach(link => {
        link.addEventListener('click', () => {
            const key = link.getAttribute('data-nav-filter');
            if (key) filterProducts(key);
        });
    });
}

function setupRevealOnScroll() {
    const selectors = ['.hero-banner', '.category-pills', '.shop-top', '.filters-sidebar', '.trending-tile', '.trust-item', '.footer-grid'];
    const els = selectors.flatMap(sel => Array.from(document.querySelectorAll(sel)));
    els.forEach(el => el.classList.add('reveal-on-scroll'));
    if (prefersReducedMotion()) { els.forEach(el => el.classList.add('is-visible')); return; }
    const obs = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) { entry.target.classList.add('is-visible'); obs.unobserve(entry.target); }
        });
    }, { threshold: 0.12 });
    els.forEach(el => obs.observe(el));
}
