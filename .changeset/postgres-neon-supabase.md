---
"@libredb/provider-postgres": patch
---

Neon and Supabase are listed as measured products, with notes on what differs from PostgreSQL there.
On Supabase, give an agent a role with SELECT alone: the `postgres` role reads past row level security, `auth.users` and the decrypted vault included.
