# Janashakthi SignFlow — Enterprise Digital Signature Card Management System

Janashakthi SignFlow is an internal digital signature collection, compliance review, and PDF signature card generation system built for Janashakthi Life Insurance.

## Key Capabilities

- **Authentic PDF Template Preservation**: Loads the official `Signacher card .pdf` master template via `pdf-lib`, verifies its SHA-256 checksum, and overlays only authorized transparent PNG signatures onto the calibrated lower-left (`ප්‍රධාන ජීවිත රක්ෂිතයාගේ අත්සන`) and lower-right (`කලත්‍රයාගේ අත්සන`) signature zones. All original Sinhala typography, declarations, checkboxes, upper signature boxes, and blank fields remain untouched.
- **Role-Based Access Control**:
  - **Administrator**: Agent onboarding approvals, suspension/reactivation, cross-agent request & document management, PDF template versioning & visual calibration tool, audit logs, and compliance settings.
  - **Insurance Agent**: Registration with company-format agent codes (e.g., `AGL/L/1024`, `JLI/WP/0451`), signature request creation, copy/WhatsApp/native share links, revocation, replacement requests, and authorized PDF preview/download/print.
  - **Customer / Spouse**: Zero-login mobile-first public signing page (`/sign/:token`) with English, Sinhala, and Tamil instructions, official declaration PDF viewer (`PDF.js`), consent acknowledgment, and responsive `SignaturePad` capture.
- **Security & Compliance**:
  - Cryptographically random 256-bit signing tokens stored strictly as salted SHA-256 hashes.
  - Atomic backend transactions preventing duplicate submissions, replay attacks, and duplicate agent codes.
  - Persistent Cloud Firestore + Private Cloud Storage (`private/templates/`, `private/signatures/`, `private/generated/`) in production via Firebase Admin SDK, with 60-second HMAC-signed download URLs.
  - Live production customer signing defaults to **disabled** (`productionSigningEnabled: false`) pending Legal, Compliance, and InfoSec approval.

## Environment Variables

Copy `.env.example` to `.env` for local development or configure in **Vercel Project Settings → Environment Variables**:

- `APP_URL`: Public production URL where this app is hosted (e.g., `https://signflow-three-omega.vercel.app`).
- `ADMIN_BOOTSTRAP_EMAIL`: Verified email address for the initial system administrator (default: `foxvpninternet@gmail.com`).
- `SIGNFLOW_TOKEN_PEPPER`: **Required in production** — cryptographically random secret (>=32 hex chars) used to salt signing token hashes and sign 60-second PDF download URLs across serverless invocations.
- `FIREBASE_SERVICE_ACCOUNT_JSON`: **Required in production** — Firebase Service Account JSON (raw or base64-encoded), OR configure `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY` individually.
- `FIREBASE_PROJECT_ID`: Firebase project ID (`wise-tine-gzp2g`).
- `FIREBASE_DATABASE_ID`: Named Firestore database ID (`ai-studio-8189e17b-4a93-4b50-81ca-04915dea04fa`).
- `FIREBASE_STORAGE_BUCKET`: Private Firebase Cloud Storage bucket (`wise-tine-gzp2g.firebasestorage.app`).
- `VITE_API_BASE_URL`: Optional frontend API base URL override (leave unset when frontend and `/api/*` share the same Vercel domain).

## Firebase Setup Instructions

1. Firebase client and database metadata is loaded from `firebase-applet-config.json`.
2. Firestore security rules are defined in `firestore.rules` (validated with `@firebase/eslint-plugin-security-rules`) and schema definitions are tracked in `firebase-blueprint.json`.
3. **Authorized Domains**: Add your production domain (e.g., `signflow-three-omega.vercel.app`) in Firebase Console → Authentication → Settings → Authorized domains.
4. **Email/Password & Google Sign-In**: Enable **Email/Password** (and **Google** if used) in Firebase Console → Authentication → Sign-in method.
5. **Cloud Storage**: Ensure the Firebase Storage bucket (`wise-tine-gzp2g.firebasestorage.app`) is provisioned so the Admin SDK can store templates, signatures, and generated PDFs privately.
6. **Admin Bootstrap**: Sign in with the verified email configured in `ADMIN_BOOTSTRAP_EMAIL` (`foxvpninternet@gmail.com`). Public registration as an administrator is blocked.

## Vercel Deployment Architecture

- `vercel.json` builds the Vite SPA into `dist/` and routes `/api` and `/api/(.*)` directly to the Node.js Express serverless function entrypoint `api/index.ts`, while non-API routes fall back to `index.html`.
- Verify deployment health at `GET /api/health` after deploying environment variables.

## Local Development, Testing & Deployment

```bash
# Install dependencies
npm install

# Run development server (Express + Vite on port 3000)
npm run dev

# Run TypeScript check and Firestore rules lint
npm run lint
npx eslint firestore.rules

# Run automated integration & deployment test suites
npm test

# Build production bundle
npm run build
npm start
```
