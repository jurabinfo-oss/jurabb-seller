import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import smtplib
import threading
import time
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from email.message import EmailMessage
from email.parser import BytesParser
from email.policy import default as email_default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse, parse_qs, urlencode
from urllib.request import Request, urlopen
from pathlib import Path

from db import (
    get_conn, init_db, BASE_DIR,
    USING_POSTGRES, store_upload, read_upload,
)
from auth import hash_password, verify_password, create_session_token, session_expiry, now_iso, is_expired

UPLOAD_DIR = Path(os.environ.get("THRIFTLOOP_UPLOAD_DIR", str(BASE_DIR / "uploads")))
os.makedirs(UPLOAD_DIR, exist_ok=True)

ADMIN_EMAIL = os.environ.get("THRIFTLOOP_ADMIN_EMAIL", "admin@thriftloop.com").strip().lower()
# Admin password is used ONLY for secure one-time initialization when no admin
# account exists. Never set a default password and never reset automatically.
ADMIN_PASSWORD = os.environ.get("THRIFTLOOP_ADMIN_PASSWORD", "")


def json_response(handler, status, data):
    body = json.dumps(
        data,
        default=lambda o: float(o) if isinstance(o, Decimal) else str(o),
    ).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
    handler.send_header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS")
    handler.end_headers()
    handler.wfile.write(body)


def read_json(handler):
    length = int(handler.headers.get("Content-Length", "0") or 0)
    if length <= 0:
        return {}
    raw = handler.rfile.read(length)
    if not raw:
        return {}
    return json.loads(raw.decode("utf-8"))


_RATE_LIMIT = {}
_RATE_LIMIT_LOCK = threading.Lock()


def get_client_ip(handler):
    forwarded = handler.headers.get("X-Forwarded-For", "")
    if forwarded:
        return forwarded.split(",")[0].strip()[:100] or "unknown"
    return (handler.client_address[0] if handler.client_address else "unknown")[:100]


def rate_limit_hit(key, limit, window_seconds):
    now = time.time()
    with _RATE_LIMIT_LOCK:
        # Opportunistic cleanup to keep memory bounded.
        if len(_RATE_LIMIT) > 5000:
            stale = [k for k, v in _RATE_LIMIT.items() if now - v[0] >= window_seconds]
            for k in stale:
                _RATE_LIMIT.pop(k, None)
        entry = _RATE_LIMIT.get(key)
        if not entry or now - entry[0] >= window_seconds:
            _RATE_LIMIT[key] = [now, 1]
            return False, 0
        entry[1] += 1
        if entry[1] > limit:
            retry_after = int(window_seconds - (now - entry[0])) + 1
            return True, max(retry_after, 1)
        return False, 0


def enforce_rate_limit(handler, key, limit, window_seconds, message):
    limited, retry_after = rate_limit_hit(key, limit, window_seconds)
    if limited:
        handler.send_response(429)
        handler.send_header("Content-Type", "application/json; charset=utf-8")
        handler.send_header("Retry-After", str(retry_after))
        handler.send_header("Access-Control-Allow-Origin", "*")
        handler.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        handler.send_header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS")
        body = json.dumps({"error": message, "retry_after_seconds": retry_after}).encode("utf-8")
        handler.send_header("Content-Length", str(len(body)))
        handler.end_headers()
        handler.wfile.write(body)
        return True
    return False


def get_bearer_token(handler):
    auth = handler.headers.get("Authorization", "")
    if auth.startswith("Bearer "):
        return auth.split(" ", 1)[1].strip()
    return None


def get_current_user(handler):
    token = get_bearer_token(handler)
    if not token:
        return None
    conn = get_conn()
    cur = conn.cursor()
    cur.execute(
        """
        SELECT s.token, s.expires_at, u.id, u.email, u.role, u.name, u.phone
        FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token = ?
        """,
        (token,),
    )
    row = cur.fetchone()
    if not row:
        conn.close()
        return None
    if is_expired(row["expires_at"]):
        cur.execute("DELETE FROM sessions WHERE token = ?", (token,))
        conn.commit()
        conn.close()
        return None
    user = dict(row)
    # attach seller profile if any
    if user["role"] == "seller":
        cur.execute("SELECT * FROM seller_profiles WHERE user_id = ?", (user["id"],))
        sp = cur.fetchone()
        user["seller_profile"] = dict(sp) if sp else None
    conn.close()
    return user


def require_role(handler, roles):
    user = get_current_user(handler)
    if not user:
        json_response(handler, 401, {"error": "Unauthorized"})
        return None
    if user["role"] not in roles:
        json_response(handler, 403, {"error": "Forbidden"})
        return None
    return user


DEFAULT_SITE_SETTINGS = {
    "categories": {
        "socks": {"label": "Socks", "enabled": True, "locked": False, "order": 1},
        "curated-pairs": {"label": "Curated Pairs", "enabled": True, "locked": False, "order": 2},
        "essentials": {"label": "Essentials", "enabled": False, "locked": True, "order": 3},
        "private-drops": {"label": "Private Drops", "enabled": False, "locked": True, "order": 4},
    },
    "defaultCategory": "socks",
}


def ensure_site_settings():
    conn = get_conn()
    cur = conn.cursor()
    cur.execute("CREATE TABLE IF NOT EXISTS site_settings (key TEXT PRIMARY KEY, value TEXT)")
    cur.execute("SELECT value FROM site_settings WHERE key = ?", ("catalog",))
    row = cur.fetchone()
    if not row:
        cur.execute(
            "INSERT INTO site_settings (key, value) VALUES (?, ?)",
            ("catalog", json.dumps(DEFAULT_SITE_SETTINGS)),
        )
        conn.commit()
    conn.close()


def get_site_settings():
    ensure_site_settings()
    conn = get_conn()
    cur = conn.cursor()
    cur.execute("SELECT value FROM site_settings WHERE key = ?", ("catalog",))
    row = cur.fetchone()
    conn.close()
    if not row:
        return json.loads(json.dumps(DEFAULT_SITE_SETTINGS))
    try:
        data = json.loads(row["value"])
        # merge defaults for any missing keys/categories
        merged = json.loads(json.dumps(DEFAULT_SITE_SETTINGS))
        if isinstance(data, dict):
            if isinstance(data.get("categories"), dict):
                merged["categories"].update(data["categories"])
            if data.get("defaultCategory"):
                merged["defaultCategory"] = data["defaultCategory"]
        return merged
    except Exception:
        return json.loads(json.dumps(DEFAULT_SITE_SETTINGS))


def save_site_settings(data):
    ensure_site_settings()
    conn = get_conn()
    cur = conn.cursor()
    cur.execute("UPDATE site_settings SET value = ? WHERE key = ?", (json.dumps(data), "catalog"))
    conn.commit()
    conn.close()


def ensure_photo_views_table():
    conn = get_conn()
    cur = conn.cursor()
    if USING_POSTGRES:
        cur.execute("""
            CREATE TABLE IF NOT EXISTS photo_views (
                id SERIAL PRIMARY KEY,
                photo_key TEXT NOT NULL,
                viewer_user_id INTEGER NOT NULL,
                order_id INTEGER,
                viewed_at TEXT NOT NULL,
                UNIQUE(photo_key, viewer_user_id)
            )
        """)
    else:
        cur.execute("""
            CREATE TABLE IF NOT EXISTS photo_views (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                photo_key TEXT NOT NULL,
                viewer_user_id INTEGER NOT NULL,
                order_id INTEGER,
                viewed_at TEXT NOT NULL,
                UNIQUE(photo_key, viewer_user_id)
            )
        """)
    conn.commit()
    conn.close()


def ensure_admin_user():
    conn = get_conn()
    cur = conn.cursor()
    cur.execute("SELECT id, role FROM users WHERE email = ?", (ADMIN_EMAIL,))
    row = cur.fetchone()
    if not row:
        if not ADMIN_PASSWORD:
            conn.close()
            print(
                "[SECURITY] Admin account not created: set THRIFTLOOP_ADMIN_PASSWORD "
                "for secure one-time admin initialization."
            )
            return
        cur.execute(
            "INSERT INTO users (email,password_hash,role,name,created_at) VALUES (?,?,?,?,?)",
            (ADMIN_EMAIL, hash_password(ADMIN_PASSWORD), "admin", "Admin", now_iso()),
        )
        conn.commit()
        conn.close()
        print(f"[SECURITY] Admin account created for {ADMIN_EMAIL}.")
        return

    # Preserve existing admin account. Never reset password automatically on restart.
    if row["role"] != "admin":
        cur.execute("UPDATE users SET role = 'admin' WHERE id = ?", (row["id"],))
        conn.commit()
    conn.close()


def parse_multipart(handler):
    """Parse multipart/form-data without the deprecated cgi module."""
    ctype = handler.headers.get("Content-Type", "")
    length = int(handler.headers.get("Content-Length", "0") or 0)
    body = handler.rfile.read(length) if length > 0 else b""
    if "multipart/form-data" not in ctype:
        return {}, {}

    raw = b"Content-Type: " + ctype.encode("utf-8") + b"\r\nMIME-Version: 1.0\r\n\r\n" + body
    msg = BytesParser(policy=email_default).parsebytes(raw)
    fields = {}
    files = {}

    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        payload = part.get_payload(decode=True) or b""
        filename = part.get_filename()
        if filename:
            files[name] = {
                "filename": filename,
                "data": payload,
                "content_type": part.get_content_type(),
            }
        else:
            charset = part.get_content_charset() or "utf-8"
            fields[name] = payload.decode(charset, errors="replace")

    return fields, files


def save_upload_bytes(data, filename, prefix="file", content_type=None):
    if not data or not filename:
        return None
    base = os.path.basename(filename)
    safe = re.sub(r"[^a-zA-Z0-9._-]", "_", base)
    name = f"{prefix}_{secrets.token_hex(8)}_{safe}"
    public_path = f"/uploads/{name}"

    if USING_POSTGRES:
        # Free Render web services have an ephemeral filesystem. Store the
        # image in Postgres so it survives sleep/restart/redeploy.
        ctype = content_type or "application/octet-stream"
        store_upload(public_path, data, ctype)
    else:
        path = UPLOAD_DIR / name
        with open(path, "wb") as f:
            f.write(data)

    return public_path


# ---------- Password recovery helpers ----------

OTP_TTL_MINUTES = 10
OTP_MAX_ATTEMPTS = 5
OTP_RESEND_SECONDS = 45


def normalize_phone(value):
    digits = re.sub(r"\D", "", value or "")
    if len(digits) > 10:
        digits = digits[-10:]
    return digits


def find_user_by_identifier(identifier):
    """Return (user, channel, destination) for an email address or mobile number."""
    identifier = (identifier or "").strip()
    if not identifier:
        return None, None, None

    conn = get_conn()
    cur = conn.cursor()
    if "@" in identifier:
        cur.execute("SELECT id,email,role,phone FROM users WHERE email = ?", (identifier.lower(),))
        row = cur.fetchone()
        conn.close()
        if not row:
            return None, "email", None
        user = dict(row)
        return user, "email", user["email"]

    target = normalize_phone(identifier)
    if len(target) < 10:
        conn.close()
        return None, "sms", None
    cur.execute("SELECT id,email,role,phone FROM users WHERE phone IS NOT NULL AND phone <> ''")
    rows = cur.fetchall()
    conn.close()
    for row in rows:
        user = dict(row)
        if normalize_phone(user["phone"]) == target:
            return user, "sms", user["phone"]
    return None, "sms", None


def mask_destination(channel, destination):
    if not destination:
        return ""
    if channel == "email":
        name, _, domain = destination.partition("@")
        return (name[:2] + "***@" + domain) if domain else destination
    digits = normalize_phone(destination)
    return ("******" + digits[-4:]) if len(digits) >= 4 else destination


# OTP debug mode intentionally removed: never return reset codes in API responses.


def smtp_configured():
    return bool(
        os.environ.get("THRIFTLOOP_SMTP_HOST")
        and (os.environ.get("THRIFTLOOP_SMTP_FROM") or os.environ.get("THRIFTLOOP_SMTP_USER"))
    )


def sms_configured():
    if os.environ.get("TWILIO_ACCOUNT_SID") and os.environ.get("TWILIO_AUTH_TOKEN") and os.environ.get("TWILIO_FROM_NUMBER"):
        return True
    return bool(os.environ.get("FAST2SMS_API_KEY"))


def send_email_otp(destination, code):
    host = os.environ.get("THRIFTLOOP_SMTP_HOST", "").strip()
    if not host:
        return False, "Email provider is not configured"

    port = int(os.environ.get("THRIFTLOOP_SMTP_PORT", "587") or 587)
    user = os.environ.get("THRIFTLOOP_SMTP_USER", "").strip()
    password = os.environ.get("THRIFTLOOP_SMTP_PASSWORD", "")
    from_addr = os.environ.get("THRIFTLOOP_SMTP_FROM", "").strip() or user
    use_ssl = os.environ.get("THRIFTLOOP_SMTP_SSL", "").strip().lower() in {"1", "true", "yes", "on"} or port == 465

    message = EmailMessage()
    message["Subject"] = "Your Jurab password reset code"
    message["From"] = from_addr
    message["To"] = destination
    message.set_content(
        "Hello,\n\n"
        f"Your Jurab verification code is: {code}\n\n"
        f"This code expires in {OTP_TTL_MINUTES} minutes. "
        "If you did not request a password reset, you can ignore this email.\n\n"
        "— Jurab"
    )

    try:
        if use_ssl:
            server = smtplib.SMTP_SSL(host, port, timeout=20)
        else:
            server = smtplib.SMTP(host, port, timeout=20)
            if os.environ.get("THRIFTLOOP_SMTP_TLS", "1").strip().lower() not in {"0", "false", "no", "off"}:
                server.starttls()
        if user:
            server.login(user, password)
        server.send_message(message)
        server.quit()
        return True, None
    except Exception as exc:
        return False, f"Email delivery failed: {exc}"


def send_sms_otp(destination, code):
    numbers = normalize_phone(destination)
    sid = os.environ.get("TWILIO_ACCOUNT_SID", "").strip()
    token = os.environ.get("TWILIO_AUTH_TOKEN", "").strip()
    from_number = os.environ.get("TWILIO_FROM_NUMBER", "").strip()

    if sid and token and from_number:
        destination_digits = re.sub(r"\D", "", str(destination or ""))
        if str(destination).strip().startswith("+"):
            to_number = "+" + destination_digits
        elif len(numbers) == 10:
            to_number = "+91" + numbers
        else:
            to_number = "+" + destination_digits
        url = f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json"
        payload = urlencode({
            "To": to_number,
            "From": from_number,
            "Body": f"Your Jurab password reset code is {code}. It expires in {OTP_TTL_MINUTES} minutes.",
        }).encode("utf-8")
        request = Request(url, data=payload, method="POST")
        request.add_header(
            "Authorization",
            "Basic " + base64.b64encode(f"{sid}:{token}".encode("utf-8")).decode("ascii"),
        )
        request.add_header("Content-Type", "application/x-www-form-urlencoded")
        try:
            with urlopen(request, timeout=20) as response:
                response.read()
            return True, None
        except HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")[:300]
            return False, f"SMS delivery failed (Twilio HTTP {exc.code}): {body}"
        except (URLError, Exception) as exc:
            return False, f"SMS delivery failed: {exc}"

    fast2sms_key = os.environ.get("FAST2SMS_API_KEY", "").strip()
    if fast2sms_key:
        request = Request(
            "https://www.fast2sms.com/dev/bulkV2",
            data=json.dumps({
                "route": "otp",
                "variables_values": code,
                "numbers": numbers,
            }).encode("utf-8"),
            method="POST",
        )
        request.add_header("authorization", fast2sms_key)
        request.add_header("Content-Type", "application/json")
        try:
            with urlopen(request, timeout=20) as response:
                response.read()
            return True, None
        except HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")[:300]
            return False, f"SMS delivery failed (Fast2SMS HTTP {exc.code}): {body}"
        except (URLError, Exception) as exc:
            return False, f"SMS delivery failed: {exc}"

    return False, "SMS provider is not configured"


def seconds_since(iso_ts):
    try:
        then = datetime.fromisoformat(iso_ts)
        if then.tzinfo is None:
            then = then.replace(tzinfo=timezone.utc)
        return (datetime.now(timezone.utc) - then).total_seconds()
    except Exception:
        return 10 ** 9


# ---------- Razorpay payment helpers ----------

def razorpay_config():
    return (
        os.environ.get("RAZORPAY_KEY_ID", "").strip(),
        os.environ.get("RAZORPAY_KEY_SECRET", "").strip(),
    )


def razorpay_configured():
    key_id, key_secret = razorpay_config()
    return bool(key_id and key_secret)


def create_razorpay_order(amount_paise, receipt):
    key_id, key_secret = razorpay_config()
    payload = json.dumps({
        "amount": int(amount_paise),
        "currency": "INR",
        "receipt": receipt,
        "payment_capture": 1,
    }).encode("utf-8")
    request = Request(
        "https://api.razorpay.com/v1/orders",
        data=payload,
        method="POST",
    )
    request.add_header("Content-Type", "application/json")
    request.add_header(
        "Authorization",
        "Basic " + base64.b64encode(f"{key_id}:{key_secret}".encode("utf-8")).decode("ascii"),
    )
    try:
        with urlopen(request, timeout=25) as response:
            return json.loads(response.read().decode("utf-8"))
    except HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:400]
        raise RuntimeError(f"Razorpay order failed (HTTP {exc.code}): {body}")
    except (URLError, Exception) as exc:
        raise RuntimeError(f"Razorpay order failed: {exc}")


def verify_razorpay_signature(order_id, payment_id, signature):
    _, key_secret = razorpay_config()
    if not key_secret:
        return False
    expected = hmac.new(
        key_secret.encode("utf-8"),
        f"{order_id}|{payment_id}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected, signature or "")


class Handler(BaseHTTPRequestHandler):
    server_version = "JurabBackend/0.1"

    def log_message(self, fmt, *args):
        print("%s - %s" % (self.address_string(), fmt % args))

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS")
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path == "/api/health":
            return json_response(self, 200, {"ok": True, "time": now_iso()})

        if path == "/api/payments/config":
            key_id, _ = razorpay_config()
            return json_response(self, 200, {
                "provider": "razorpay",
                "configured": razorpay_configured(),
                "key_id": key_id if razorpay_configured() else None,
            })

        if path == "/api/site-settings":
            return json_response(self, 200, {"settings": get_site_settings()})

        if path.startswith("/uploads/"):
            return self.serve_upload(path)

        if path == "/api/auth/me":
            user = get_current_user(self)
            if not user:
                return json_response(self, 401, {"error": "Unauthorized"})
            user.pop("token", None)
            user.pop("expires_at", None)
            return json_response(self, 200, {"user": user})

        if path == "/api/photo-views/status":
            user = get_current_user(self)
            if not user:
                return json_response(self, 401, {"error": "Unauthorized"})
            key = (qs.get("key") or [""])[0].strip()
            if not key:
                return json_response(self, 400, {"error": "Missing key"})
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT viewed_at FROM photo_views WHERE photo_key=? AND viewer_user_id=?", (key, user["id"]))
            row = cur.fetchone()
            conn.close()
            return json_response(self, 200, {"key": key, "viewed": bool(row), "viewed_at": (row["viewed_at"] if row else None)})

        if path == "/api/admin/invites":
            user = require_role(self, ["admin"])
            if not user:
                return
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT * FROM seller_invites ORDER BY created_at DESC")
            rows = [dict(r) for r in cur.fetchall()]
            conn.close()
            return json_response(self, 200, {"invites": rows})

        if path == "/api/invites/validate":
            token = (qs.get("token") or [""])[0].strip()
            if not token:
                return json_response(self, 400, {"valid": False, "error": "Missing token"})
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT * FROM seller_invites WHERE token = ?", (token,))
            row = cur.fetchone()
            conn.close()
            if not row or row["status"] != "active":
                return json_response(self, 200, {"valid": False})
            return json_response(self, 200, {"valid": True, "token": token})

        if path == "/api/products":
            conn = get_conn()
            cur = conn.cursor()
            cur.execute(
                """
                SELECT p.*, u.email as seller_email, sp.seller_code, sp.full_name as seller_full_name, sp.photo_path as seller_photo, sp.verification_status as seller_verification_status
                FROM products p
                JOIN users u ON u.id = p.seller_user_id
                LEFT JOIN seller_profiles sp ON sp.user_id = p.seller_user_id
                WHERE p.status = 'active'
                ORDER BY p.created_at DESC
                """
            )
            rows = []
            for r in cur.fetchall():
                d = dict(r)
                # anonymize for public
                d["seller"] = {
                    "seller_code": d.pop("seller_code", None),
                    "photo_path": d.pop("seller_photo", None),
                    "verification_status": d.pop("seller_verification_status", None),
                }
                d.pop("seller_email", None)
                d.pop("seller_full_name", None)
                rows.append(d)
            conn.close()
            return json_response(self, 200, {"products": rows})

        if m := re.match(r"^/api/products/(\d+)$", path):
            pid = int(m.group(1))
            conn = get_conn()
            cur = conn.cursor()
            cur.execute(
                """
                SELECT p.*, sp.seller_code, sp.photo_path as seller_photo
                FROM products p LEFT JOIN seller_profiles sp ON sp.user_id = p.seller_user_id
                WHERE p.id = ?
                """,
                (pid,),
            )
            r = cur.fetchone()
            conn.close()
            if not r:
                return json_response(self, 404, {"error": "Not found"})
            d = dict(r)
            d["seller"] = {"seller_code": d.pop("seller_code", None), "photo_path": d.pop("seller_photo", None)}
            return json_response(self, 200, {"product": d})

        if path == "/api/orders":
            user = require_role(self, ["admin", "seller", "customer"])
            if not user:
                return
            conn = get_conn()
            cur = conn.cursor()
            base = """
                SELECT o.*, p.name AS product_name, sp.seller_code
                FROM orders o
                LEFT JOIN products p ON p.id = o.product_id
                LEFT JOIN seller_profiles sp ON sp.user_id = o.seller_user_id
            """
            if user["role"] == "admin":
                cur.execute(base + " ORDER BY o.created_at DESC")
            elif user["role"] == "seller":
                cur.execute(base + " WHERE o.seller_user_id = ? ORDER BY o.created_at DESC", (user["id"],))
            else:
                cur.execute(base + " WHERE o.buyer_user_id = ? ORDER BY o.created_at DESC", (user["id"],))
            rows = [dict(r) for r in cur.fetchall()]
            conn.close()
            return json_response(self, 200, {"orders": rows})

        if path == "/api/admin/summary":
            user = require_role(self, ["admin"])
            if not user:
                return
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT COUNT(*) AS n FROM users WHERE role='customer'")
            customers = cur.fetchone()["n"]
            cur.execute("SELECT COUNT(*) AS n FROM seller_profiles")
            sellers = cur.fetchone()["n"]
            cur.execute("SELECT COUNT(*) AS n FROM products WHERE status='active'")
            active_products = cur.fetchone()["n"]
            cur.execute("SELECT COALESCE(SUM(amount),0) AS total FROM orders")
            order_value = cur.fetchone()["total"]
            cur.execute("""
                SELECT o.*, p.name AS product_name, sp.seller_code
                FROM orders o
                LEFT JOIN products p ON p.id=o.product_id
                LEFT JOIN seller_profiles sp ON sp.user_id=o.seller_user_id
                ORDER BY o.created_at DESC LIMIT 5
            """)
            recent_orders = [dict(r) for r in cur.fetchall()]
            cur.execute("SELECT * FROM seller_profiles ORDER BY created_at DESC LIMIT 5")
            new_sellers = [dict(r) for r in cur.fetchall()]
            conn.close()
            return json_response(self, 200, {
                "summary": {
                    "customers": customers,
                    "sellers": sellers,
                    "active_products": active_products,
                    "order_value": order_value,
                },
                "recent_orders": recent_orders,
                "new_sellers": new_sellers,
            })

        if path == "/api/admin/users":
            user = require_role(self, ["admin"])
            if not user:
                return
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT id,email,role,name,created_at FROM users ORDER BY created_at DESC")
            rows = [dict(r) for r in cur.fetchall()]
            conn.close()
            return json_response(self, 200, {"users": rows})

        if path == "/api/admin/sellers":
            user = require_role(self, ["admin"])
            if not user:
                return
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("""
                SELECT sp.*,
                    (SELECT COUNT(*) FROM products p WHERE p.seller_user_id = sp.user_id) AS product_count,
                    (SELECT COUNT(*) FROM orders o WHERE o.seller_user_id = sp.user_id) AS order_count
                FROM seller_profiles sp ORDER BY sp.created_at DESC
            """)
            rows = [dict(r) for r in cur.fetchall()]
            conn.close()
            return json_response(self, 200, {"sellers": rows})

        if path == "/api/admin/products":
            user = require_role(self, ["admin"])
            if not user:
                return
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("""
                SELECT p.*, sp.seller_code, sp.full_name AS seller_name
                FROM products p LEFT JOIN seller_profiles sp ON sp.user_id = p.seller_user_id
                ORDER BY p.created_at DESC
            """)
            rows = [dict(r) for r in cur.fetchall()]
            conn.close()
            return json_response(self, 200, {"products": rows})

        if path == "/api/seller/products":
            user = require_role(self, ["seller"])
            if not user:
                return
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT * FROM products WHERE seller_user_id = ? ORDER BY created_at DESC", (user["id"],))
            rows = [dict(r) for r in cur.fetchall()]
            conn.close()
            return json_response(self, 200, {"products": rows})

        if m := re.match(r"^/api/sellers/(\d+)/reviews$", path):
            sid = int(m.group(1))
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT id,rating,text,created_at FROM reviews WHERE seller_user_id = ? ORDER BY created_at DESC", (sid,))
            rows = [dict(r) for r in cur.fetchall()]
            conn.close()
            return json_response(self, 200, {"reviews": rows})

        return json_response(self, 404, {"error": "Not found"})

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/auth/login":
            data = read_json(self)
            ip = get_client_ip(self)
            email = (data.get("email") or "").strip().lower()
            if enforce_rate_limit(self, f"login:ip:{ip}", 20, 300, "Too many login attempts. Please wait and try again."):
                return
            if email and enforce_rate_limit(self, f"login:account:{email}", 10, 300, "Too many login attempts for this account. Please wait and try again."):
                return
            password = data.get("password") or ""
            role = data.get("role")
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT * FROM users WHERE email = ?", (email,))
            u = cur.fetchone()
            if not u or not verify_password(password, u["password_hash"]):
                conn.close()
                return json_response(self, 401, {"error": "Invalid credentials"})
            if role and u["role"] != role and not (role == "admin" and u["role"] == "admin"):
                conn.close()
                return json_response(self, 401, {"error": "Invalid credentials for role"})
            token = create_session_token()
            cur.execute(
                "INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)",
                (token, u["id"], now_iso(), session_expiry()),
            )
            conn.commit()
            user = dict(u)
            user.pop("password_hash", None)
            if user["role"] == "seller":
                cur.execute("SELECT * FROM seller_profiles WHERE user_id = ?", (u["id"],))
                sp = cur.fetchone()
                user["seller_profile"] = dict(sp) if sp else None
            conn.close()
            return json_response(self, 200, {"token": token, "user": user})

        if path == "/api/auth/register-customer":
            data = read_json(self)
            email = (data.get("email") or "").strip().lower()
            password = data.get("password") or ""
            name = (data.get("name") or "").strip() or email.split("@")[0]
            phone = (data.get("phone") or "").strip()
            if not email or not password:
                return json_response(self, 400, {"error": "Email and password required"})
            if len(password) < 6:
                return json_response(self, 400, {"error": "Password must be at least 6 characters"})
            if phone and len(normalize_phone(phone)) < 10:
                return json_response(self, 400, {"error": "Enter a valid mobile number"})
            conn = get_conn()
            cur = conn.cursor()
            try:
                cur.execute(
                    "INSERT INTO users (email,password_hash,role,name,phone,created_at) VALUES (?,?,?,?,?,?)",
                    (email, hash_password(password), "customer", name, phone or None, now_iso()),
                )
                uid = cur.lastrowid
                token = create_session_token()
                cur.execute(
                    "INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)",
                    (token, uid, now_iso(), session_expiry()),
                )
                conn.commit()
            except Exception as e:
                conn.close()
                return json_response(self, 400, {"error": "Could not create account", "detail": str(e)})
            cur.execute("SELECT id,email,role,name,phone,created_at FROM users WHERE id = ?", (uid,))
            user = dict(cur.fetchone())
            conn.close()
            return json_response(self, 201, {"token": token, "user": user})

        if path == "/api/auth/logout":
            token = get_bearer_token(self)
            if token:
                conn = get_conn()
                conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
                conn.commit()
                conn.close()
            return json_response(self, 200, {"ok": True})

        if path == "/api/auth/forgot-password":
            data = read_json(self)
            identifier = (data.get("identifier") or "").strip()
            ip = get_client_ip(self)
            if enforce_rate_limit(self, f"forgot:ip:{ip}", 10, 600, "Too many password reset requests. Please wait and try again."):
                return
            if identifier and enforce_rate_limit(self, f"forgot:id:{identifier.lower()}", 5, 600, "Too many password reset requests. Please wait and try again."):
                return
            if not identifier:
                return json_response(self, 400, {"error": "Email address or mobile number required"})

            user, channel, destination = find_user_by_identifier(identifier)
            if not user or not destination:
                return json_response(self, 404, {"error": "No account found with that email or mobile number"})

            conn = get_conn()
            cur = conn.cursor()
            cur.execute(
                "SELECT * FROM password_resets WHERE user_id = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1",
                (user["id"],),
            )
            latest = cur.fetchone()
            if latest and seconds_since(latest["created_at"]) < OTP_RESEND_SECONDS:
                conn.close()
                return json_response(self, 429, {"error": "Please wait a moment before requesting another code"})

            provider_ready = smtp_configured() if channel == "email" else sms_configured()
            if not provider_ready:
                conn.close()
                provider = "Email" if channel == "email" else "SMS"
                return json_response(self, 503, {
                    "error": f"{provider} delivery for password recovery is not configured yet. "
                             "Please contact Jurab support."
                })

            code = f"{secrets.randbelow(1000000):06d}"
            if channel == "email":
                sent, error = send_email_otp(destination, code)
            else:
                sent, error = send_sms_otp(destination, code)
            if not sent:
                conn.close()
                return json_response(self, 502, {"error": error or "Could not send the verification code"})

            expires_at = (datetime.now(timezone.utc) + timedelta(minutes=OTP_TTL_MINUTES)).isoformat()
            cur.execute(
                "UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL",
                (now_iso(), user["id"]),
            )
            cur.execute(
                """INSERT INTO password_resets
                   (user_id,channel,destination,code_hash,attempts,created_at,expires_at,used_at)
                   VALUES (?,?,?,?,?,?,?,?)""",
                (user["id"], channel, destination, hash_password(code), 0, now_iso(), expires_at, None),
            )
            conn.commit()
            conn.close()

            return json_response(self, 200, {
                "ok": True,
                "channel": channel,
                "destination": mask_destination(channel, destination),
            })

        if path == "/api/auth/reset-password":
            data = read_json(self)
            ip = get_client_ip(self)
            identifier = (data.get("identifier") or "").strip()
            if enforce_rate_limit(self, f"reset:ip:{ip}", 20, 600, "Too many reset attempts. Please wait and try again."):
                return
            if identifier and enforce_rate_limit(self, f"reset:id:{identifier.lower()}", 10, 600, "Too many reset attempts. Please wait and try again."):
                return
            code = (data.get("code") or "").strip()
            password = data.get("password") or ""
            if not identifier or not code or not password:
                return json_response(self, 400, {"error": "Email/mobile, code and new password are required"})
            if len(password) < 6:
                return json_response(self, 400, {"error": "Password must be at least 6 characters"})

            user, _, _ = find_user_by_identifier(identifier)
            if not user:
                return json_response(self, 400, {"error": "Invalid or expired verification code"})

            conn = get_conn()
            cur = conn.cursor()
            cur.execute(
                "SELECT * FROM password_resets WHERE user_id = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1",
                (user["id"],),
            )
            reset = cur.fetchone()
            if not reset or is_expired(reset["expires_at"]):
                conn.close()
                return json_response(self, 400, {"error": "The verification code has expired. Request a new one."})
            if int(reset["attempts"] or 0) >= OTP_MAX_ATTEMPTS:
                conn.close()
                return json_response(self, 429, {"error": "Too many incorrect attempts. Request a new code."})
            if not verify_password(code, reset["code_hash"]):
                cur.execute("UPDATE password_resets SET attempts = attempts + 1 WHERE id = ?", (reset["id"],))
                conn.commit()
                conn.close()
                return json_response(self, 400, {"error": "Invalid verification code"})

            cur.execute("UPDATE users SET password_hash = ? WHERE id = ?", (hash_password(password), user["id"]))
            cur.execute("UPDATE password_resets SET used_at = ? WHERE id = ?", (now_iso(), reset["id"]))
            # Log out every existing session so a stolen session cannot survive a reset.
            cur.execute("DELETE FROM sessions WHERE user_id = ?", (user["id"],))
            conn.commit()
            conn.close()
            return json_response(self, 200, {"ok": True})

        if path == "/api/admin/site-settings":
            user = require_role(self, ["admin"])
            if not user:
                return
            data = read_json(self)
            current = get_site_settings()
            incoming = data.get("settings") if isinstance(data.get("settings"), dict) else data
            if not isinstance(incoming, dict):
                return json_response(self, 400, {"error": "Invalid settings payload"})

            categories = current.get("categories", {})
            incoming_cats = incoming.get("categories")
            if isinstance(incoming_cats, dict):
                for key, value in incoming_cats.items():
                    if key not in categories or not isinstance(value, dict):
                        continue
                    # keep label/order/locked from defaults unless explicitly provided
                    categories[key]["enabled"] = bool(value.get("enabled", categories[key].get("enabled")))
                    if "locked" in value:
                        categories[key]["locked"] = bool(value["locked"])
                    if "label" in value and isinstance(value["label"], str):
                        categories[key]["label"] = value["label"]
                    if "order" in value:
                        try:
                            categories[key]["order"] = int(value["order"])
                        except Exception:
                            pass
            current["categories"] = categories
            default_cat = incoming.get("defaultCategory")
            if isinstance(default_cat, str) and default_cat in categories:
                current["defaultCategory"] = default_cat
            save_site_settings(current)
            return json_response(self, 200, {"settings": current})

        if path == "/api/admin/invites":
            user = require_role(self, ["admin"])
            if not user:
                return
            token = secrets.token_urlsafe(18)
            conn = get_conn()
            cur = conn.cursor()
            cur.execute(
                "INSERT INTO seller_invites (token,status,created_by,created_at) VALUES (?,?,?,?)",
                (token, "active", user["id"], now_iso()),
            )
            conn.commit()
            cur.execute("SELECT * FROM seller_invites WHERE token = ?", (token,))
            invite = dict(cur.fetchone())
            conn.close()
            return json_response(self, 201, {"invite": invite})

        if path == "/api/seller/signup":
            # multipart form: invite_token + fields + photo
            ctype = self.headers.get("Content-Type", "")
            if "multipart/form-data" not in ctype:
                return json_response(self, 400, {"error": "Expected multipart/form-data"})
            fields, files = parse_multipart(self)
            invite_token = (fields.get("invite_token") or "").strip()
            full_name = (fields.get("full_name") or "").strip()
            email = (fields.get("email") or "").strip().lower()
            phone = (fields.get("phone") or "").strip()
            password = fields.get("password") or ""
            city = (fields.get("city") or "").strip()
            nationality = (fields.get("nationality") or "Indian").strip()
            handover_address = (fields.get("handover_address") or "").strip()
            photo = files.get("photo")

            if not invite_token:
                return json_response(self, 400, {"error": "Invite token required"})
            if not all([full_name, email, phone, password, city, nationality, handover_address]):
                return json_response(self, 400, {"error": "Missing required fields"})
            if nationality.lower() != "indian":
                return json_response(self, 400, {"error": "Nationality must be Indian"})
            if not photo or not photo.get("data"):
                return json_response(self, 400, {"error": "Real photo is required"})

            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT * FROM seller_invites WHERE token = ? AND status = 'active'", (invite_token,))
            invite = cur.fetchone()
            if not invite:
                conn.close()
                return json_response(self, 400, {"error": "Invalid or used invite"})
            cur.execute("SELECT id FROM users WHERE email = ?", (email,))
            if cur.fetchone():
                conn.close()
                return json_response(self, 400, {"error": "Email already registered"})

            try:
                cur.execute(
                    "INSERT INTO users (email,password_hash,role,name,phone,created_at) VALUES (?,?,?,?,?,?)",
                    (email, hash_password(password), "seller", full_name, phone, now_iso()),
                )
                uid = cur.lastrowid
                photo_path = save_upload_bytes(
                    photo["data"], photo["filename"],
                    prefix=f"seller_{uid}",
                    content_type=photo.get("content_type"),
                )
                seller_code = "SELL-" + secrets.token_hex(4).upper()
                cur.execute(
                    """INSERT INTO seller_profiles
                       (user_id,seller_code,full_name,phone,city,nationality,handover_address,photo_path,verification_status,created_at)
                       VALUES (?,?,?,?,?,?,?,?,?,?)""",
                    (uid, seller_code, full_name, phone, city, "Indian", handover_address, photo_path, "pending", now_iso()),
                )
                cur.execute(
                    "UPDATE seller_invites SET status='used', used_at=?, used_by_user_id=? WHERE id=?",
                    (now_iso(), uid, invite["id"]),
                )
                token = create_session_token()
                cur.execute(
                    "INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)",
                    (token, uid, now_iso(), session_expiry()),
                )
                conn.commit()
                cur.execute("SELECT id,email,role,name,phone,created_at FROM users WHERE id=?", (uid,))
                user = dict(cur.fetchone())
                cur.execute("SELECT * FROM seller_profiles WHERE user_id=?", (uid,))
                user["seller_profile"] = dict(cur.fetchone())
            except Exception as e:
                conn.rollback()
                conn.close()
                return json_response(self, 500, {"error": "Signup failed", "detail": str(e)})
            conn.close()
            return json_response(self, 201, {"token": token, "user": user})

        if path == "/api/checkout/create":
            user = require_role(self, ["customer"])
            if not user:
                return
            data = read_json(self)
            raw_items = data.get("items")
            if not raw_items and data.get("product_id"):
                raw_items = [{"product_id": data.get("product_id"), "quantity": data.get("quantity") or 1}]
            if not isinstance(raw_items, list) or not raw_items:
                return json_response(self, 400, {"error": "At least one product is required"})

            buyer_delivery_address = (data.get("buyer_delivery_address") or "").strip()
            buyer_phone = (data.get("buyer_phone") or "").strip()
            preferred_delivery_time = data.get("preferred_delivery_time")
            note = (data.get("note") or "").strip()
            custom_request = data.get("custom_request") if isinstance(data.get("custom_request"), dict) else None
            custom_request_json = None
            custom_request_status = None
            custom_request_fee = 0.0
            if custom_request and custom_request.get("enabled"):
                tags = custom_request.get("tags") if isinstance(custom_request.get("tags"), list) else []
                allowed_tags = {"Extended Wear", "Custom Request", "Personal Note", "Vacuum Sealed"}
                tags = [t for t in tags if isinstance(t, str) and t in allowed_tags][:6]
                instructions = (custom_request.get("instructions") or "").strip()[:1000]
                try:
                    custom_request_fee = max(0.0, float(custom_request.get("addon_fee") or 0))
                except (TypeError, ValueError):
                    custom_request_fee = 0.0
                custom_request_json = json.dumps({
                    "enabled": True,
                    "tags": tags,
                    "instructions": instructions,
                    "addon_fee": custom_request_fee,
                })
                custom_request_status = "Pending Approval"
            if not buyer_delivery_address or not buyer_phone:
                return json_response(self, 400, {"error": "Delivery address and phone number are required"})

            requested = []
            for raw in raw_items:
                try:
                    pid = int(raw.get("product_id"))
                    qty = max(1, int(raw.get("quantity") or 1))
                except (TypeError, ValueError):
                    return json_response(self, 400, {"error": "Invalid product in cart"})
                if qty > 10:
                    return json_response(self, 400, {"error": "Maximum quantity is 10 per product"})
                requested.append((pid, qty))

            conn = get_conn()
            cur = conn.cursor()
            products = []
            total = 0.0
            for pid, qty in requested:
                cur.execute("SELECT * FROM products WHERE id = ? AND status = 'active'", (pid,))
                product = cur.fetchone()
                if not product:
                    conn.close()
                    return json_response(self, 400, {"error": "One of the products is no longer available"})
                products.append((product, qty))
                total += float(product["price"]) * qty
            total += float(custom_request_fee or 0)

            if total <= 0:
                conn.close()
                return json_response(self, 400, {"error": "Invalid order total"})

            checkout_ref = "CHK-" + secrets.token_hex(6).upper()
            razorpay_order = None
            if razorpay_configured():
                try:
                    razorpay_order = create_razorpay_order(round(total * 100), checkout_ref)
                except RuntimeError as exc:
                    conn.close()
                    return json_response(self, 502, {"error": str(exc)})

            payment_status = "pending" if razorpay_order else "unpaid"
            payment_provider = "razorpay" if razorpay_order else "manual"
            payment_order_id = razorpay_order["id"] if razorpay_order else None

            first_order = True
            for product, qty in products:
                for _ in range(qty):
                    order_code = "ORD-" + secrets.token_hex(4).upper()
                    line_amount = float(product["price"]) + (float(custom_request_fee or 0) if first_order else 0.0)
                    cur.execute(
                        """INSERT INTO orders
                           (order_code,product_id,buyer_user_id,seller_user_id,buyer_name,buyer_phone,
                            buyer_delivery_address,preferred_delivery_time,note,status,amount,
                            checkout_ref,payment_status,payment_provider,payment_order_id,payment_id,
                            paid_at,created_at,updated_at,custom_request_json,custom_request_status,custom_request_fee)
                           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                        (
                            order_code, product["id"], user["id"], product["seller_user_id"],
                            user.get("name"), buyer_phone, buyer_delivery_address,
                            preferred_delivery_time, note, "requested", line_amount,
                            checkout_ref, payment_status, payment_provider, payment_order_id,
                            None, None, now_iso(), now_iso(),
                            custom_request_json, custom_request_status, (custom_request_fee if first_order else 0.0),
                        ),
                    )
                    first_order = False

            for pid in {product["id"] for product, _ in products}:
                cur.execute("UPDATE products SET status='sold' WHERE id=?", (pid,))

            conn.commit()
            cur.execute("SELECT * FROM orders WHERE checkout_ref = ? ORDER BY id", (checkout_ref,))
            orders = [dict(row) for row in cur.fetchall()]
            conn.close()

            if razorpay_order:
                key_id, _ = razorpay_config()
                payment = {
                    "provider": "razorpay",
                    "key_id": key_id,
                    "order_id": razorpay_order["id"],
                    "amount": razorpay_order["amount"],
                    "currency": razorpay_order.get("currency", "INR"),
                    "checkout_ref": checkout_ref,
                }
            else:
                payment = {"provider": "manual", "label": "Cash on delivery"}

            return json_response(self, 201, {
                "checkout_ref": checkout_ref,
                "orders": orders,
                "total": total,
                "payment": payment,
            })

        if path == "/api/checkout/cancel":
            user = require_role(self, ["customer"])
            if not user:
                return
            data = read_json(self)
            checkout_ref = (data.get("checkout_ref") or "").strip()
            if not checkout_ref:
                return json_response(self, 400, {"error": "checkout_ref required"})

            conn = get_conn()
            cur = conn.cursor()
            cur.execute(
                "SELECT * FROM orders WHERE checkout_ref = ? AND buyer_user_id = ? ORDER BY id",
                (checkout_ref, user["id"]),
            )
            rows = [dict(row) for row in cur.fetchall()]
            if not rows:
                conn.close()
                return json_response(self, 404, {"error": "Order not found"})
            if any(row["payment_status"] == "paid" for row in rows):
                conn.close()
                return json_response(self, 400, {"error": "A paid order cannot be cancelled this way"})

            for row in rows:
                cur.execute(
                    "UPDATE orders SET status='cancelled', payment_status='cancelled', updated_at=? WHERE id=?",
                    (now_iso(), row["id"]),
                )
                cur.execute(
                    "UPDATE products SET status='active' WHERE id=? AND status='sold'",
                    (row["product_id"],),
                )
            conn.commit()
            conn.close()
            return json_response(self, 200, {"ok": True})

        if path == "/api/checkout/verify":
            user = require_role(self, ["customer"])
            if not user:
                return
            data = read_json(self)
            checkout_ref = (data.get("checkout_ref") or "").strip()
            razorpay_order_id = (data.get("razorpay_order_id") or "").strip()
            razorpay_payment_id = (data.get("razorpay_payment_id") or "").strip()
            razorpay_signature = (data.get("razorpay_signature") or "").strip()
            if not all([checkout_ref, razorpay_order_id, razorpay_payment_id, razorpay_signature]):
                return json_response(self, 400, {"error": "Payment verification details are required"})

            conn = get_conn()
            cur = conn.cursor()
            cur.execute(
                "SELECT * FROM orders WHERE checkout_ref = ? AND buyer_user_id = ? ORDER BY id",
                (checkout_ref, user["id"]),
            )
            rows = [dict(row) for row in cur.fetchall()]
            if not rows:
                conn.close()
                return json_response(self, 404, {"error": "Order not found"})
            if rows[0]["payment_order_id"] and rows[0]["payment_order_id"] != razorpay_order_id:
                conn.close()
                return json_response(self, 400, {"error": "Payment does not match this order"})
            if rows[0]["payment_status"] == "paid":
                conn.close()
                return json_response(self, 200, {"ok": True, "orders": rows})
            if not verify_razorpay_signature(razorpay_order_id, razorpay_payment_id, razorpay_signature):
                conn.close()
                return json_response(self, 400, {"error": "Payment signature verification failed"})

            cur.execute(
                """UPDATE orders
                   SET payment_status='paid', payment_provider='razorpay', payment_id=?,
                       paid_at=?, updated_at=?
                   WHERE checkout_ref=? AND buyer_user_id=?""",
                (razorpay_payment_id, now_iso(), now_iso(), checkout_ref, user["id"]),
            )
            conn.commit()
            cur.execute("SELECT * FROM orders WHERE checkout_ref = ? ORDER BY id", (checkout_ref,))
            orders = [dict(row) for row in cur.fetchall()]
            conn.close()
            return json_response(self, 200, {"ok": True, "orders": orders})

        if path == "/api/orders":
            # Legacy single-item endpoint: protected. No guest checkout.
            user = require_role(self, ["customer"])
            if not user:
                return
            data = read_json(self)
            product_id = data.get("product_id")
            buyer_delivery_address = (data.get("buyer_delivery_address") or "").strip()
            buyer_phone = (data.get("buyer_phone") or "").strip()
            preferred_delivery_time = data.get("preferred_delivery_time")
            note = (data.get("note") or "").strip()
            if not product_id or not buyer_delivery_address or not buyer_phone:
                return json_response(self, 400, {"error": "product_id, buyer_delivery_address, buyer_phone required"})
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT * FROM products WHERE id = ? AND status='active'", (product_id,))
            p = cur.fetchone()
            if not p:
                conn.close()
                return json_response(self, 404, {"error": "Product not available"})
            order_code = "ORD-" + secrets.token_hex(4).upper()
            cur.execute(
                """INSERT INTO orders
                   (order_code,product_id,buyer_user_id,seller_user_id,buyer_name,buyer_phone,buyer_delivery_address,preferred_delivery_time,note,status,amount,created_at,updated_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    order_code, p["id"], user["id"],
                    p["seller_user_id"], (user.get("name") if user else None), buyer_phone,
                    buyer_delivery_address, preferred_delivery_time, note,
                    "requested", p["price"], now_iso(), now_iso(),
                ),
            )
            # mark one-of-one item as sold in demo logic? keep simple: set sold
            cur.execute("UPDATE products SET status='sold' WHERE id=?", (p["id"],))
            conn.commit()
            oid = cur.lastrowid
            cur.execute("SELECT * FROM orders WHERE id=?", (oid,))
            order = dict(cur.fetchone())
            conn.close()
            return json_response(self, 201, {"order": order})

        if m := re.match(r"^/api/orders/(\d+)/status$", path):
            user = require_role(self, ["admin", "seller"])
            if not user:
                return
            oid = int(m.group(1))
            data = read_json(self)
            status = (data.get("status") or "").strip()
            if not status:
                return json_response(self, 400, {"error": "status required"})
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT * FROM orders WHERE id=?", (oid,))
            o = cur.fetchone()
            if not o:
                conn.close()
                return json_response(self, 404, {"error": "Not found"})
            if user["role"] == "seller" and o["seller_user_id"] != user["id"]:
                conn.close()
                return json_response(self, 403, {"error": "Forbidden"})
            cur.execute("UPDATE orders SET status=?, updated_at=? WHERE id=?", (status, now_iso(), oid))
            conn.commit()
            cur.execute("SELECT * FROM orders WHERE id=?", (oid,))
            order = dict(cur.fetchone())
            conn.close()
            return json_response(self, 200, {"order": order})

        if m := re.match(r"^/api/sellers/(\d+)/reviews$", path):
            sid = int(m.group(1))
            user = require_role(self, ["customer"])
            if not user:
                return
            data = read_json(self)
            try:
                rating = int(data.get("rating") or 0)
            except (TypeError, ValueError):
                rating = 0
            text = (data.get("text") or "").strip()
            order_id = data.get("order_id")
            if rating < 1 or rating > 5 or not text:
                return json_response(self, 400, {"error": "rating 1-5 and text required"})

            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT id FROM users WHERE id = ? AND role = 'seller'", (sid,))
            if not cur.fetchone():
                conn.close()
                return json_response(self, 404, {"error": "Seller not found"})

            if order_id is not None:
                try:
                    order_id = int(order_id)
                except (TypeError, ValueError):
                    conn.close()
                    return json_response(self, 400, {"error": "Invalid order_id"})
                cur.execute(
                    "SELECT id, seller_user_id, buyer_user_id, status FROM orders WHERE id = ?",
                    (order_id,),
                )
                order = cur.fetchone()
                if not order or order["buyer_user_id"] != user["id"] or order["seller_user_id"] != sid:
                    conn.close()
                    return json_response(self, 403, {"error": "Order is not eligible for this review"})
                if order["status"] != "delivered":
                    conn.close()
                    return json_response(self, 400, {"error": "Reviews are allowed after delivery"})
                cur.execute(
                    "SELECT id FROM reviews WHERE seller_user_id = ? AND buyer_user_id = ? AND order_id = ?",
                    (sid, user["id"], order_id),
                )
                if cur.fetchone():
                    conn.close()
                    return json_response(self, 409, {"error": "Review already exists for this order"})

            cur.execute(
                "INSERT INTO reviews (seller_user_id,buyer_user_id,order_id,rating,text,created_at) VALUES (?,?,?,?,?,?)",
                (sid, user["id"], order_id, rating, text, now_iso()),
            )
            conn.commit()
            rid = cur.lastrowid
            cur.execute("SELECT id,seller_user_id,rating,text,created_at FROM reviews WHERE id=?", (rid,))
            rev = dict(cur.fetchone())
            conn.close()
            return json_response(self, 201, {"review": rev})

        if path == "/api/seller/products":
            user = require_role(self, ["seller"])
            if not user:
                return
            ctype = self.headers.get("Content-Type", "")
            if "multipart/form-data" not in ctype:
                return json_response(self, 400, {"error": "Expected multipart/form-data"})
            fields, files = parse_multipart(self)
            name = (fields.get("name") or "").strip()
            category = (fields.get("category") or "").strip().lower()
            price_raw = (fields.get("price") or "").strip()
            condition = (fields.get("condition") or "").strip()
            description = (fields.get("description") or "").strip()
            allowed = {"socks", "curated-pairs", "essentials", "private-drops", "panties", "bra", "underwear"}
            try:
                price = float(price_raw)
            except (TypeError, ValueError):
                return json_response(self, 400, {"error": "Valid price required"})
            if not name or category not in allowed or price <= 0:
                return json_response(self, 400, {"error": "Name, valid category and price required"})
            image = files.get("image")
            image_path = save_upload_bytes(
                image["data"], image["filename"],
                prefix="product",
                content_type=image.get("content_type"),
            ) if image else None
            conn = get_conn()
            cur = conn.cursor()
            cur.execute(
                """INSERT INTO products (seller_user_id,name,category,price,condition,description,image_path,status,created_at)
                   VALUES (?,?,?,?,?,?,?,?,?)""",
                (user["id"], name, category, price, condition or None, description or None,
                 image_path, "active", now_iso()),
            )
            conn.commit()
            pid = cur.lastrowid
            cur.execute("SELECT * FROM products WHERE id=?", (pid,))
            product = dict(cur.fetchone())
            conn.close()
            return json_response(self, 201, {"product": product})

        if m := re.match(r"^/api/seller/products/(\d+)/status$", path):
            user = require_role(self, ["seller"])
            if not user:
                return
            pid = int(m.group(1))
            data = read_json(self)
            status = (data.get("status") or "").strip().lower()
            if status not in {"active", "sold", "hidden"}:
                return json_response(self, 400, {"error": "Invalid status"})
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("UPDATE products SET status=? WHERE id=? AND seller_user_id=?", (status, pid, user["id"]))
            if cur.rowcount == 0:
                conn.close()
                return json_response(self, 404, {"error": "Product not found"})
            conn.commit()
            cur.execute("SELECT * FROM products WHERE id=?", (pid,))
            product = dict(cur.fetchone())
            conn.close()
            return json_response(self, 200, {"product": product})

        if path == "/api/photo-views/mark":
            user = get_current_user(self)
            if not user:
                return json_response(self, 401, {"error": "Unauthorized"})
            data = read_json(self)
            key = (data.get("key") or "").strip()
            order_id = data.get("order_id")
            if not key:
                return json_response(self, 400, {"error": "Missing key"})
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("SELECT id, viewed_at FROM photo_views WHERE photo_key=? AND viewer_user_id=?", (key, user["id"]))
            row = cur.fetchone()
            if row:
                conn.close()
                return json_response(self, 200, {"ok": True, "viewed": True, "viewed_at": row["viewed_at"]})
            viewed_at = now_iso()
            try:
                cur.execute(
                    "INSERT INTO photo_views (photo_key, viewer_user_id, order_id, viewed_at) VALUES (?,?,?,?)",
                    (key, user["id"], order_id, viewed_at),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                cur.execute("SELECT viewed_at FROM photo_views WHERE photo_key=? AND viewer_user_id=?", (key, user["id"]))
                row = cur.fetchone()
                conn.close()
                return json_response(self, 200, {"ok": True, "viewed": True, "viewed_at": (row["viewed_at"] if row else viewed_at)})
            conn.close()
            return json_response(self, 200, {"ok": True, "viewed": True, "viewed_at": viewed_at})

        if m := re.match(r"^/api/seller/orders/(\d+)/custom-request$", path):
            user = require_role(self, ["seller"])
            if not user:
                return
            oid = int(m.group(1))
            data = read_json(self)
            status = (data.get("status") or "").strip()
            norm = {
                "Pending Approval": "Pending Approval",
                "Accept": "Accepted",
                "Accepted": "Accepted",
                "Counter": "Countered",
                "Countered": "Countered",
                "Decline": "Declined",
                "Declined": "Declined",
            }.get(status)
            if not norm:
                return json_response(self, 400, {"error": "Invalid status"})
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("UPDATE orders SET custom_request_status=?, updated_at=? WHERE id=? AND seller_user_id=?", (norm, now_iso(), oid, user["id"]))
            if cur.rowcount == 0:
                conn.close()
                return json_response(self, 404, {"error": "Order not found"})
            conn.commit()
            cur.execute("SELECT * FROM orders WHERE id=?", (oid,))
            row = cur.fetchone()
            conn.close()
            return json_response(self, 200, {"order": dict(row) if row else None})

        return json_response(self, 404, {"error": "Not found"})

    def serve_upload(self, path):
        # path like /uploads/filename
        if USING_POSTGRES:
            record = read_upload(path)
            if not record:
                return json_response(self, 404, {"error": "Not found"})
            data = bytes(record["data"])
            ctype = record["content_type"] or "application/octet-stream"
        else:
            name = path.rsplit("/", 1)[-1]
            fs_path = UPLOAD_DIR / name
            try:
                fs_path = fs_path.resolve()
                if UPLOAD_DIR.resolve() not in fs_path.parents:
                    return json_response(self, 403, {"error": "Forbidden"})
                if not fs_path.exists() or not fs_path.is_file():
                    return json_response(self, 404, {"error": "Not found"})
                data = fs_path.read_bytes()
                ext = fs_path.suffix.lower()
                ctype = {
                    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
                    ".gif": "image/gif", ".webp": "image/webp",
                }.get(ext, "application/octet-stream")
            except Exception:
                return json_response(self, 404, {"error": "Not found"})

        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)


def run(host="0.0.0.0", port=3001):
    init_db()
    ensure_admin_user()
    ensure_site_settings()
    ensure_photo_views_table()
    httpd = ThreadingHTTPServer((host, port), Handler)
    print(f"Jurab backend running on http://{host}:{port}")
    httpd.serve_forever()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "3001"))
    run(port=port)
