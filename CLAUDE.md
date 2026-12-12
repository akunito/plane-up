# plane-up: our Plane fork (prod plane.akunito.com)

- **Trunk is `akunito/mobile-v1.4.1`**: plane-deploy builds it. `origin/HEAD` and `preview` are upstream's; never base work or PRs on them. We take no upstream releases; security fixes are ported (dotfiles `/plane-security-review`).
- **Gate: `scripts/gate`** (about 2.5 s, runs at pre-push through husky, on the PUSHED commits and trees). G1 = plane-deploy's rule 0: a commit that touches fork code (`apps/web/{core,app,ce,helpers,lib,styles}`, `apps/web/vite.shopping*.ts`, `apps/web/package.json`, `apps/api/plane/`, `packages/`) must touch a `tests/` dir in the SAME commit; refused on a trunk push, warned on branches. G2 = no direct `requestIdleCallback`/`cancelIdleCallback` (APLANE-1). G3 = G1's copy matches dotfiles' deploy.sh. G4 = `.husky/pre-push` is exactly the one line, and the pushed `scripts/gate` still passes its selftest and G3. `scripts/gate --selftest` proves the checks fail on bad input. `scripts/gate --full [ref]` = plane-deploy stage 1 (L1 unit, L2 pytest, L0 build + typecheck) on the VPS runner, for a ref already on origin (16 min measured 2026-12-12, 12 of them L2's 1924 pytest).
- New worktree: husky's generated dir is not versioned, so no hook runs until `cp -r "$(git rev-parse --git-common-dir)/../.husky/_" .husky/` (`scripts/gate` warns when it is missing).
- The host has no pnpm, so upstream's lint-staged pre-commit cannot run: commit with `HUSKY=0 git commit …`, never push with `HUSKY=0` or `--no-verify`.
- Local tsc and vitest are not the truth (no workspace dists, no jsdom): the VPS L0/L1 are. Type baselines: apps/web ≤ 2 errors, everything else 0. The API suite runs locally in docker (AGENTS.md "Backend tests" + project memory).
- **Plane changes only through `plane-deploy` on VPS_PROD**: never copy a bundle, edit `~/.homelab/plane*` or restart the stack by hand. Suite and deploy code: dotfiles `system/app/plane-tests/` (its README lists every stage).
- Memory: `~/.claude/projects/-home-akunito-Projects-plane-up/memory/MEMORY.md` (fork code; read it first) and dotfiles `index_plane.md` (running Plane, deploy approvals).

## Verify on the real surface

1. Push the branch, then `scripts/gate --full <sha>`: evidence = the PASS lines (L0-01…10, vitest and pytest summaries) and, for a fix, the failing run before it.
2. Dev, a sanitized copy of prod: `ssh -A -p 56777 akunito@100.64.0.6 'plane-deploy --dev-only --ref <branch>'` runs rule 0, L1/L2/L0, the image, L3/L4 and L5 E2E + VR against https://plane-dev.local.akunito.com. Open any `BASELINE CREATED` image before trusting it.
3. Look at it: Brave on this machine at plane-dev (screenshot), the phone through the Realme (memory `reference_realme_adb_cdp_testing.md`). One spec: `~/.dotfiles/system/app/plane-tests/run.sh e2e <sha> -g "<title>"`; it drives what dev SERVES, so deploy the change to dev first.
4. Prod: `plane-deploy --yes` (dev gate, swap, L7 smoke, automatic rollback, Telegram report). After a lost ssh the truth is `~/.homelab/plane{,-dev}/.deployed-ref`.
