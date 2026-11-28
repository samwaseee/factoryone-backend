# FactoryOne Backend

## Leave and approval flow (development)

Use the seeded accounts from `src/db/seed.js` (the demo password is `Demo@123`) after running `npm run db:migrate` and `npm run db:seed`. Start the API with `npm run dev`; all endpoints below use `/api/v1` and require `Authorization: Bearer <token>`.

1. Log in as an employee with `POST /api/v1/auth/login` and save `data.token`.
2. Submit leave with `POST /api/v1/leave`, for example:

   ```json
   { "type": "annual", "from_date": "2026-12-10", "to_date": "2026-12-12", "reason": "Family event" }
   ```

3. Log in as that employee's manager (`manager@factoryone.com`) and inspect `GET /api/v1/approvals/pending`. If the requester has no manager, the active HR officer receives it. An HR officer's requests go to an active admin.
4. Decide with `POST /api/v1/approvals/{id}/decision`, using `{ "decision": "approved", "comment": "Approved" }` or `{ "decision": "rejected", "comment": "Please choose other dates" }`. Rejections require a comment.
5. Check the employee's `GET /api/v1/leave/mine` and `GET /api/v1/notifications` for the updated status and notification. A pending request can be cancelled by its owner with `POST /api/v1/leave/{id}/cancel`.

`GET /api/v1/approvals/history`, `GET /api/v1/approvals/{id}`, notification pagination (`?page=1&limit=20`), `GET /api/v1/notifications/unread-count`, `PATCH /api/v1/notifications/{id}/read`, and `POST /api/v1/notifications/read-all` cover the remaining read flows.

The leave, approval, notification, and audit write paths are implemented against the migrations. No real database migration, API flow, or database-backed smoke test was run as part of this change.
