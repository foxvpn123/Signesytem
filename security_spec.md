# Security Specification — Janashakthi SignFlow

## 1. Data Invariants
1. **Default-Deny Baseline**: Every Firestore path not explicitly matched is denied (`allow read, write: if false`).
2. **No Self-Assigned Privileges**: Users registering via client SDK can only create `/users/{uid}` with `role == 'agent'` and `status == 'pending_approval'`. They cannot create or modify `/admins/{uid}` or promote themselves to `admin` or `active`.
3. **Strict Agent Data Isolation**: An agent can read/list/create `/signature_requests`, `/signer_assignments`, `/signature_submissions`, and `/generated_documents` ONLY where `agentUid == request.auth.uid`. Cross-agent access is unconditionally denied.
4. **Master Gate Relational Sync**: Sub-resources (`signer_assignments`, `signature_submissions`, `generated_documents`) verify parent `signature_requests` ownership and prevent orphaned creation.
5. **Immutable Submissions & Audit Events**: `signature_submissions` and `audit_events` cannot be updated or deleted by any client. `generated_documents` cannot be modified or deleted by agents.
6. **Temporal Integrity**: `createdAt` and `updatedAt` timestamps on client-written documents must equal `request.time`, and `createdAt` is immutable on update.
7. **PII Isolation**: User emails and agent mobile numbers are readable only by the owning user (`request.auth.uid == userId`) or a verified administrator.
8. **Server-Side Private Storage & Hashed Tokens**: Raw 256-bit signing tokens, signature PNG binaries, and generated PDF binaries are never stored in public Firestore fields or public URLs; they reside exclusively in private server storage and SHA-256 hashed server tables.

## 2. Dirty Dozen Adversarial Payloads
1. **Self-Promotion on User Create**: `{ uid: "attacker", email: "a@b.com", fullName: "Attacker", role: "admin", status: "active", createdAt: serverTimestamp, updatedAt: serverTimestamp }` -> `PERMISSION_DENIED`.
2. **Ghost Field Shadow Update**: Updating `/agents/{uid}` with `{ mobile: "+94771234567", status: "active", isAdmin: true }` -> `PERMISSION_DENIED`.
3. **Unverified Admin Email Spoof**: Accessing admin routes with `email == "foxvpninternet@gmail.com"` and `email_verified == false` -> `PERMISSION_DENIED`.
4. **Cross-Agent Request Read**: Agent A calling `get(/signature_requests/req_owned_by_agent_B)` -> `PERMISSION_DENIED`.
5. **Unfiltered List Scraping**: Agent A querying `/signature_requests` without `where("agentUid", "==", uid)` -> `PERMISSION_DENIED`.
6. **ID Poisoning**: Creating `/signature_requests/{2KB_junk_id}` -> `PERMISSION_DENIED` by `isValidId()`.
7. **Client Timestamp Forgery**: Creating `/signature_requests/{id}` with backdated `createdAt` (`!= request.time`) -> `PERMISSION_DENIED`.
8. **Terminal State Bypass**: Agent updating a `completed` or `revoked` request back to `pending` -> `PERMISSION_DENIED`.
9. **Submission Mutation**: Agent attempting to `update` or `delete` a `/signature_submissions/{id}` record -> `PERMISSION_DENIED`.
10. **Audit Trail Tampering**: Any user attempting to `update` or `delete` `/audit_events/{id}` -> `PERMISSION_DENIED`.
11. **Public Signing Token Scraping**: Unauthenticated or non-admin user reading `/signing_tokens/{id}` -> `PERMISSION_DENIED`.
12. **Pending Agent Request Creation**: Agent with `status == "pending_approval"` attempting to create `/signature_requests/{id}` -> `PERMISSION_DENIED`.
