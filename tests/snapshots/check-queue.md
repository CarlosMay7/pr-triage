# 🚦 Merge Queue Check: PR #2

**💥 Blocked**

- Conflicts with queued PR #3 (position 1) in package-lock.json
- Conflicts with queued PR #1 (position 2) in app.ts
- Queued PR #6 (position 3) was not taken into account: the branches share no history

> `acme/shop` · `main` at `4d6ca6f1` · PR at `c8c2f4ba` · merge method: squash · Git 2.52.0 · 1234 ms · 2026-01-01T00:00:00.000Z

| Step | Result |
|---|---|
| Merge into `main` | ✅ Clean |
| Merge after the queue | 💥 Conflict: `app.ts`, `package-lock.json` |

### Queue Ahead of It

| Position | PR | Title | Merge in the Queue | Conflicts with #2 in |
|---|---|---|---|---|
| 1 | #3 | Update zod | ✅ Clean | `package-lock.json` |
| 2 | #1 | Add coupons | ✅ Clean | `app.ts` |
| 3 | #6 | Imported from elsewhere | ⚠️ Not evaluated: the branches share no history | — |