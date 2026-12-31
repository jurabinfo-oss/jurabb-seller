// Thriftloop / Jurab frontend configuration
// Supabase project (publishable values only - safe for frontend).
window.THRIFTLOOP_SUPABASE_URL = window.THRIFTLOOP_SUPABASE_URL || "https://pysuspbnofzgzozwqett.supabase.co";
window.THRIFTLOOP_SUPABASE_ANON_KEY = window.THRIFTLOOP_SUPABASE_ANON_KEY || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB5c3VzcGJub2Z6Z3pvendxZXR0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTg3MDgxMTgsImV4cCI6MjExNDI4NDExOH0._9DYbYHi1gK6L4vEiku2Ef5fbTtbVUsNJ8zhNiUB9dE";

// API base points to the Supabase Edge Function router (`supabase/functions/api`).
// The frontend calls paths like `/api/auth/login`, so base must be:
//   https://<project-ref>.supabase.co/functions/v1
window.THRIFTLOOP_API_BASE = window.THRIFTLOOP_API_BASE || (window.THRIFTLOOP_SUPABASE_URL.replace(/\/$/, "") + "/functions/v1");

// Legacy Render backend (disabled after migration):
// window.THRIFTLOOP_API_BASE = "https://jurabb-seller.onrender.com";
