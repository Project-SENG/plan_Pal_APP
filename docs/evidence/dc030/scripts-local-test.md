# Local test, 2026-12-16 (base 98861b9)
Run without containers: Node 24.21.0, PostgreSQL 16, a local Caddy, placeholder Supabase values.
- npm ci, build, prune to production dependencies: pass
- migrations 001-003, then a second run: pass
- API in production mode behind Caddy HTTPS (localhost certificate): live 200, ready 200,
  web routes 200, unauthenticated API 401, foreign origin 403
- smoke.sh: pass
- classification refresh from built output: pass
- backup + restore-verify on the migrated schema: pass, 19 tables
- compose.staging.yaml: `config` valid
- earlier, two-table fixture: altered fingerprint and corrupted dump both fail as expected

NOT tested: Docker image builds, the Compose stack, PostgreSQL 18, real Supabase sign-in,
microphone, any deployed server, rollback rehearsal.
