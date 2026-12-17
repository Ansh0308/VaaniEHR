# Viva demo script — simulated prototype only

Say this first: **“VaaniEHR is a simulated-data research prototype, not for real patients or clinical use. Every external integration shown is clearly identified as a mock, fixture, or unverified configuration.”**

Use only the README's local fake-data setup. Do not enter patient data, real ABHA identities, credentials, or a real WhatsApp number.

## Local demo startup (Phase 6C)

1. Prerequisites: Docker Desktop running, `npm install`, `npm run py:setup`, `npm run setup:env`.
2. Ensure Postgres is up, migrated, and seeded:
   ```powershell
   npm run db:up
   npm run db:migrate
   npm run seed:dev
   ```
3. Launch all three services in isolated synthetic demo mode (never modifies `.env` files):
   ```powershell
   npm run dev:demo
   ```
   - Web UI: `http://localhost:5173` (API: `http://localhost:4000`, Speech/AI: `http://localhost:8000`)
   - Credentials: read-only from git-ignored `data/dev-credentials.json` (`staff`, `doctor`, `admin`, `researcher`).
   - Fixtures loaded automatically: `_toy` pathways (`toy_condition_a`, `toy_condition_b`, `toy_condition_c`), `_toy/slot-map.json`, `toy-concepts.json` (`toy_c_toy_symptom_1`, `toy_c_toy_symptom_2`, `toy_c_toy_redflag_1`), `ASR_ENABLE_MOCK=true`, and `LLM_PROVIDER=mock`.

| Step | Show | Evidence and precise claim |
|---|---|---|
| 1. Login and consent | Development login (`staff` -> lookup fake phone -> start session, or `doctor`), simulated-data banner, consent screen (grant `audio` + `ai_processing`) | Standalone prototype behavior with local fake data; not ClinicOS authentication. |
| 2. Mic-free transcript & facts | In the **Demo mode - simulated transcript (no microphone)** box, click **Load synthetic transcript** (loads `Namaste, tav kyarthi chhe?` and `Drug-A twice a day.`), click **Save now** (or wait for autosave), then click **Extract facts** | Mock/sample extraction (`Test mode - sample extraction`) and doctor-review controls. Not proof of live ASR accuracy or clinical fact validity. |
| 3. Fact & concept confirmation (`q1`) | Confirm `Namaste, tav kyarthi` and click **Confirm concept** (`toy symptom one (unreviewed list)`, id `toy_c_toy_symptom_1`) | The Question Panel updates from `ABSTAIN` to `q1` / `q2` (`Toy question: is toy symptom 2 present?`) with `Test pathway - not clinical`. |
| 4. Asked vs. Answered & Red-flag (`q1` -> `q2`) | Click **Asked** on the suggested question (records it so it is not repeated; does not fill the slot). Then click **Add a fact by hand**, enter `toy warning sign`, click **Add fact**, and click **Confirm concept** (`toy_c_toy_redflag_1`) | Real question-engine mechanics on non-clinical toy content. Marking **Asked** avoids repeats; confirming a fact + concept supplies the answer/slot and triggers the red-flag banner (`Acknowledge` to clear). |
| 5. Working condition & undo | Select `Toy condition A` as working condition, then test **Undo** and re-select | Candidate list shows supporting/opposing facts with no percentage or confidence score. |
| 6. Prescription draft | Open Prescription tab and add a clearly fake medicine such as `Drug-A (FAKE)` | Prescription-entry mechanics only. No medicine recommendation, dose calculation, interaction check, or safety decision is demonstrated. |
| 7. Sign-off and audit | Review/sign page, safety-not-configured acknowledgement, record version, audit chain | Prototype sign-off, immutable snapshot/amendment, and audit-chain behavior. The acknowledgement explicitly means Phase 7 safety checks were not run. |
| 8. FHIR tab | Generated bundle and its validator state | Bundle generation exists. If a local validator is configured, its result applies to this generated fixture-like local record; otherwise show “Not validated.” Do not claim government submission, complete NRCeS conformance, or ABDM interoperability. |
| 9. ABHA page (optional) | Mode notice and mock identity flow | The default is a mock with fake identities. Do not call it an ABHA verification. Sandbox support is credential-gated and unverified. |
| 10. Gujarati summary (optional) | Preview, doctor approval, and send log | The default sender is a mock: it records a log and sends no message. No Meta account, approved template, or delivery evidence exists. Gujarati wording remains unreviewed. |
| 11. Evaluation evidence (optional) | `/eval` -> **Question Baselines** tab and `docs/EVALUATION_PLAN.md` | Tooling and small acted/synthetic fixtures exist. Mock baselines are visibly labeled `synthetic_mock`; results are protocol demonstrations, not a clinical evaluation or published benchmark. |

## Troubleshooting

- **Question Panel shows "Not enough information, no suggestion" (`ABSTAIN`)**: Ensure you started with `npm run dev:demo` (not bare `npm run dev:api`, which loads 0 pathways from `seed/pathways/`), granted `audio` + `ai_processing` consent, confirmed the fact, AND clicked **Confirm concept** on the fact.
- **Extraction shows "Test mode - sample extraction"**: Expected in demo mode (`LLM_PROVIDER=mock`); no external LLM API is called.
- **Resetting demo data safely**: Never manually edit database rows. To re-seed fake users/patients idempotently run `npm run seed:dev` (or start a new consultation session from `/doctor`). Only if a full wipe of local dev tables is desired, run `npm run db:reset` followed by `npm run db:migrate && npm run seed:dev`.

## Questions to answer directly

**Is it safe for real patients?** No. It is restricted to simulated/acted data. Phase 7 clinical safety is not implemented; the project does not claim medical safety.

**Is ABHA/WhatsApp/FHIR live?** No. ABHA and WhatsApp default to mocks. FHIR is generated and checked against local golden fixtures when the validator is configured; no external endpoint is demonstrated.

**What clinical content is real?** None of the committed pathways or safety rules are clinical. The pathways are toys; Phase 7 has metadata/locking preparation only. Clinical content needs cited sources and clinician approval.

**What has been verified?** Code and automated tests verify specific prototype behavior. They do not verify clinical suitability, external credentials, regulatory compliance, user acceptance, or research claims.
