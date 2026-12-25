# Jurab - Thrift Store E-Commerce Website

A modern, professional UI/UX thrift store website for selling pre-loved kurtis and ladies' socks with three distinct dashboards.

## Features

### 🛍️ Storefront
- **Modern Homepage** - Clean hero section with a refined pink accent
- **Product Catalog** - Browse kurtis and ladies' socks
- **Shopping Cart** - Add items to cart with sidebar functionality
- **Category Filtering** - Filter by Kurtis, Socks, or All
- **Responsive Design** - Mobile-friendly interface

### 👨‍💼 Seller Dashboard
- **Overview** - Sales stats, orders, earnings at a glance
- **Product Management** - Add, edit, and manage listings
- **Order Management** - Track and update order status
- **Shipping** - Add tracking numbers and courier details
- **Earnings** - View transaction history and analytics
- **Anonymous Profile** - Seller identity hidden from buyers

### 👑 Admin Dashboard
- **Platform Overview** - Total users, sellers, products, revenue
- **User Management** - Manage customers
- **Seller Management** - Monitor all sellers
- **Product Moderation** - Approve/reject listings
- **Order Monitoring** - View all platform orders
- **Reports & Flags** - Handle user reports
- **Privacy Settings** - Maintain buyer-seller anonymity

### 🛒 Customer Dashboard
- **Profile Management** - Update personal information
- **Order History** - Track all orders with status
- **Wishlist** - Save favorite items
- **Address Management** - Manage shipping addresses
- **Anonymous Shopping** - Identity hidden from sellers

## Privacy Features
- **Buyer-Seller Anonymity** - Buyers and sellers cannot see each other's personal information
- **Anonymous IDs** - Displayed as "Anonymous" throughout the platform
- **Admin Access** - Only admins can view full details for platform safety

## Tech Stack
- **HTML5** - Semantic markup
- **CSS3** - Modern styling with CSS variables, soft shadows, transitions
- **Vanilla JavaScript** - No frameworks, pure JS
- **Python backend** - `backend/` uses Python stdlib with SQLite locally and PostgreSQL in production
- **Font Awesome** - Icons
- **Google Fonts (Poppins)** - Typography

## Backend (MVP)

The `backend/` folder contains a Python API for real accounts, admin-managed seller
invites, invite-gated seller signup with photo upload, products, orders, and reviews.
It uses SQLite locally and PostgreSQL when `DATABASE_URL` is set (Render Postgres).

```bash
cd backend
python3 server.py
```

- API: `http://localhost:3001`
- Admin is created once on first run when `THRIFTLOOP_ADMIN_PASSWORD` is set
  (and `THRIFTLOOP_ADMIN_EMAIL` optionally overrides the email). No default admin
  password is used, existing admin accounts are preserved, and passwords are not
  reset automatically on restart.
- Local data: `backend/data/thriftloop.db`; local uploads: `backend/uploads/`
- Production: set `DATABASE_URL` to a Postgres connection string. Accounts, orders,
  products and uploaded images are then stored in Postgres so they survive Render
  sleep/restarts (a Free Render web service has no persistent disk).
- Password recovery: configure SMTP (`THRIFTLOOP_SMTP_*`) and/or Twilio
  (`TWILIO_*`) or Fast2SMS (`FAST2SMS_API_KEY`) to deliver 6-digit reset codes.
  OTP codes are never returned by the API.
- Online payments: set `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`. Without them,
  checkout falls back to cash on delivery.

See `backend/README.md` for the full API list and environment variables.

### Frontend ↔ backend
- `js/config.js` sets `window.THRIFTLOOP_API_BASE`.
- Production backend: `https://jurabb-seller.onrender.com`. For local work, use `http://localhost:3001`.
- `js/api.js` provides a small fetch wrapper + Bearer token helpers.
- All dashboards, products, orders, reviews and invites are read from the backend.
  There are no generated/demo products, sellers, orders or statistics. Empty tables
  simply show "No data yet".

## Getting Started

1. Start the backend (optional, for real accounts/invites):
   ```bash
   cd backend && python3 server.py
   ```
2. Serve the frontend from the project root:
   ```bash
   python3 -m http.server 8000
   ```
3. Open `http://localhost:8000`.

## File Structure
```
SweetSite/
├── index.html          # Main storefront
├── js/
│   ├── app.js          # Storefront JavaScript
│   ├── api.js          # Backend API client helper
│   └── config.js       # API base URL config
├── css/
│   └── style.css       # Main styles
├── backend/
│   ├── server.py       # Python HTTP API
│   ├── db.py           # SQLite/Postgres schema + connection adapter
│   ├── auth.py         # Password hashing/session helpers
│   ├── data/           # Local SQLite database (created on run)
│   └── uploads/        # Local uploaded seller photos
├── pages/
│   ├── admin/          # Admin dashboard
│   ├── seller/         # Seller dashboard + signup
│   └── customer/       # Customer dashboard
└── README.md
```

## Accounts
- **Admin**: secure one-time initialization via environment variables (`THRIFTLOOP_ADMIN_EMAIL` / `THRIFTLOOP_ADMIN_PASSWORD`) when no admin account exists. No default password; existing admin account is preserved.
- **Seller**: invite-only. Admin generates a single-use link from Seller Invites.
- **Customer**: buyers create their own account from the login modal.

## Design Highlights
- **Clean Light Theme** - Bright white background with blush and berry-pink accents
- **Minimal, Professional UI** - Soft borders, restrained shadows and generous spacing
- **Cohesive Palette** - Two pinks, white and soft ink applied across every page
- **Card-based Layout** - Clean, modern card designs
- **Accessible Contrast** - Readable text and buttons throughout
- **Mobile Responsive** - Works on all device sizes

---

Built with ❤️ for sustainable fashion
