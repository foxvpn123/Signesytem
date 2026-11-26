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
  - Atomic SQLite transactions preventing duplicate submissions, replay attacks, and duplicate agent codes.
  - Private server filesystem storage (`storage/private/`) with 60-second HMAC-signed download URLs.
  - Live production customer signing defaults to **disabled** (`productionSigningEnabled: false`) pending Legal, Compliance, and InfoSec approval.

## Environment Variables

Copy `.env.example` to `.env` if running outside AI Studio:

- `APP_URL`: Public base URL for generated signing links.
- `ADMIN_BOOTSTRAP_EMAIL`: Verified email address for the initial system administrator (default: `foxvpninternet@gmail.com`).
- `SIGNFLOW_TOKEN_PEPPER`: Optional server secret for token hashing and short-lived download HMAC signatures.

## Firebase Setup Instructions

1. Firebase configuration is loaded from `firebase-applet-config.json`.
2. Firestore security rules are defined in `firestore.rules` (validated with `@firebase/eslint-plugin-security-rules`) and schema definitions are tracked in `firebase-blueprint.json`.
3. **Email/Password Sign-In Provider**: If agents will register using Email & Password (in addition to Google Sign-In), enable **Email/Password** in Firebase Console &rarr; Authentication &rarr; Sign-in method.
4. **Admin Bootstrap**: Sign in with the verified email configured in `ADMIN_BOOTSTRAP_EMAIL` (`foxvpninternet@gmail.com`). Public registration as an administrator is blocked.

## Local Development, Testing & Deployment

```bash
# Install dependencies
npm install

# Run development server (Express + Vite on port 3000)
npm run dev

# Run TypeScript check and Firestore rules lint
npm run lint
npx eslint firestore.rules

# Run automated integration & PDF pixel-preservation test suite
npm test

# Build production bundle
npm run build
npm start
```
