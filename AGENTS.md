# Lunsjguiden

Norwegian site for finding and reviewing workplace canteens. Express renders EJS on the server, HTMX handles interactions, and data is in Firestore. Everything runs as one Cloud Function behind Firebase Hosting. See `README.md` for structure and local setup.

## Commands

Run the tests from the repo root. They need Java 21 and only use the local Firestore emulator:

```bash
npx firebase-tools emulators:exec --only firestore --project demo-lunsj "npm --prefix server test"
```

## Deployment

- Merging or pushing to `main` deploys Hosting and the function to production. Work on a branch and open a PR.
- The workflow does not deploy `firestore.rules` or `firestore.indexes.json`. Deploy those separately, and deploy a new index before the code that queries it.
- Never run `server/seed.js` or tests against production.

## Rules that are easy to break

- **Firestore stays closed to clients.** All access goes through the server with the Admin SDK. Review documents contain `clientId`, so never send it to the browser or open the rules.
- **Treat request values as untrusted types.** Bodies can contain arrays and objects. Use the helpers in `server/lib/validation.js`, and pass IDs through `documentId()` before `.doc()`.
- **Wrap async routes in `asyncRoute()`.** Express 4 does not catch rejected promises.
- **Keep `trust proxy` at 2.** Behind Firebase Hosting, the last forwarded address belongs to Google and changes between requests. Tests cannot prove this; after changing it, check on the live site that `RateLimit-Remaining` drops across repeated requests.
- **No inline scripts or `onclick`.** The Content Security Policy blocks them. Put handlers in `public/app.js`. New external hosts must be added to the policy in `server/index.js`.
- **Update reviews and canteen totals in the same transaction.** `averageRating`, `ratingDistribution` and `info` are stored on the canteen, not calculated on read.

## Conventions

- User-facing text and the README are in Norwegian Bokmål. Code, comments and commits are in English.
- Pages must be useful as server-rendered HTML. Use HTMX for enhancement.
- Add a test in `server/test/` when changing server behavior.

## Decisions

- Stay on Express, EJS and HTMX. Do not migrate to a frontend framework.
- Visitors are identified by a random `clientId` in `localStorage`. Do not replace this with cookies unless asked.
