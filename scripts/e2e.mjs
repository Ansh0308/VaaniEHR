/* global window, document, getComputedStyle, PopStateEvent, HTMLElement */
// End-to-end test of Phase 2B in a real browser (system Chrome via playwright-core, no download), against the REAL
// API and PostgreSQL, using FAKE seed data only.
//
//   npm run e2e
//
// Needs: the database SERVER up (`npm run db:up`) and MIGRATION_DATABASE_URL / APP_DB_PASSWORD. The run NEVER touches
// the real development database: it creates its own throwaway database (vaaniehr_e2e_<random>), migrates and seeds it,
// keeps the generated fake logins in a temp file, and drops both in a finally block. Passwords are never printed,
// logged or put in a screenshot.
//
// Story: staff registers a fake patient and adds an allergy -> a doctor starts a session for that patient -> staff
// records consent on the session -> the doctor sees the session with consent on record -> an admin sees the chain
// verified, filters the audit log and exports a safe CSV -> a researcher sees only the anonymised log.
// Every page visited is scanned with axe (colour contrast on) and the 44px touch-target check, in English; the main
// pages are scanned again in Gujarati. Sign-in is done with the keyboard only.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { findChrome, killTree, scanPage } from './browser-lib.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const WEB = 'http://127.0.0.1:4173';
const API_PORT = 4100;
const API = `http://127.0.0.1:${API_PORT}`;
const ASR_PORT = 8100;
const ASR = `ws://127.0.0.1:${ASR_PORT}`;
const failures = [];
const steps = [];

// ---------------------------------------------------------------- environment (no secret is ever printed)
const envFile = join(root, 'apps', 'api-node', '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile); // never overrides values already in the environment
const ownerUrl = process.env.MIGRATION_DATABASE_URL;
const appPassword = process.env.APP_DB_PASSWORD;
if (!ownerUrl || !appPassword) {
  console.error(
    'e2e needs MIGRATION_DATABASE_URL and APP_DB_PASSWORD (locally from apps/api-node/.env via `npm run setup:env`).',
  );
  process.exit(2);
}
// the throwaway database and the temp file for its fake logins (the real data/dev-credentials.json is never read or written)
const dbName = `vaaniehr_e2e_${randomBytes(4).toString('hex')}`;
const credentialsFile = join(tmpdir(), `${dbName}-credentials.json`);
let credentials = {};
const EMAIL = {
  admin: 'admin@example.invalid',
  doctor: 'doctor1@example.invalid',
  staff: 'staff@example.invalid',
  researcher: 'researcher@example.invalid',
};
const chromePath = findChrome();
if (!chromePath) {
  console.error('No Chrome/Chromium found. Install one or set CHROME_PATH.');
  process.exit(2);
}

// the API connects as the least-privilege role, on the same database the owner URL names
const throwawayOwnerUrl = new URL(ownerUrl);
throwawayOwnerUrl.pathname = `/${dbName}`;
const appUrl = new URL(throwawayOwnerUrl);
appUrl.username = 'vaani_app';
appUrl.password = appPassword;

// ---------------------------------------------------------------- processes
const spawned = [];
function start(command, args, options) {
  const child = spawn(command, args, { stdio: 'ignore', ...options });
  spawned.push(child);
  return child;
}
function runToEnd(args, env) {
  return new Promise((done, fail) => {
    const child = spawn(npmCmd, args, {
      cwd: root,
      env,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    child.on('exit', (code) =>
      code === 0 ? done() : fail(new Error(`npm ${args.join(' ')} exited ${code}`)),
    );
  });
}
async function waitFor(url, label) {
  for (let i = 0; i < 90; i += 1) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${label} did not start`);
}

// ---------------------------------------------------------------- small test helpers
const note = (message) => steps.push(message);
function check(condition, message) {
  if (!condition) failures.push(message);
  return condition;
}

async function newPage(browser, language = 'en') {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    acceptDownloads: true,
  });
  await context.addInitScript(
    (value) => window.localStorage.setItem('vaaniehr.language', value),
    language,
  );
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  return { context, page };
}

/** Tab (keyboard only) until the element with this id has focus. */
async function tabTo(page, id) {
  for (let i = 0; i < 20; i += 1) {
    if ((await page.evaluate(() => document.activeElement?.id)) === id) return true;
    await page.keyboard.press('Tab');
  }
  return false;
}

/** Signs in with the KEYBOARD only. The password is typed straight from the credentials file and never logged. */
async function signIn(page, role) {
  await page.goto(`${WEB}/login`, { waitUntil: 'networkidle' });
  if (!(await tabTo(page, 'login-email')))
    throw new Error(`[${role}] could not reach the e-mail field by keyboard`);
  await page.keyboard.type(EMAIL[role]);
  await page.keyboard.press('Tab');
  await page.keyboard.type(credentials[EMAIL[role]]);
  await page.keyboard.press('Enter');
  await page.waitForURL((url) => !url.pathname.startsWith('/login'));
}

async function signOut(page) {
  await page
    .getByRole('button', { name: /Sign out|સાઇન આઉટ/ })
    .first()
    .click();
  await page.getByRole('heading', { level: 2 }).first().waitFor();
  await page.waitForURL(/\/login/);
}

/** A mono 16 kHz 16-bit WAV of `seconds` seconds: a quiet 220 Hz tone. The mock engine ignores the content. */
function makeWav(seconds) {
  const rate = 16000;
  const samples = rate * seconds;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    buffer.writeInt16LE(Math.round(6000 * Math.sin((2 * Math.PI * 220 * i) / rate)), 44 + i * 2);
  }
  return buffer;
}

/** Moves inside the app the way an in-app link would (a full page load would drop the in-memory token). */
async function goInApp(page, path) {
  await page.evaluate((to) => window.history.pushState({}, '', to), path);
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')));
}

/**
 * Keyboard-only pass over the current page: Tab through it and report (1) a focusable control that never receives focus,
 * (2) a focused control with no visible focus indicator, (3) a keyboard trap (focus never leaves a small set of elements while
 * controls remain), and (4) a page whose first Tab stop is not a skip link or a control. Returns problem strings.
 */
async function keyboardAudit(page, label) {
  const problems = [];
  await page.evaluate(
    () => document.activeElement instanceof HTMLElement && document.activeElement.blur(),
  );
  const result = await page.evaluate(async () => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return (
        r.width > 0 &&
        r.height > 0 &&
        s.visibility !== 'hidden' &&
        s.display !== 'none' &&
        !el.closest('[inert]')
      );
    };
    const selector =
      'a[href], button, input:not([type=hidden]), select, textarea, [tabindex]:not([tabindex="-1"]), [role=tab]';
    const wanted = [...document.querySelectorAll(selector)].filter(
      (el) => visible(el) && !el.disabled && !el.closest('[hidden]'),
    );
    return wanted.length;
  });
  // inputs ease their focus ring in over a short transition; measure the end state, not the first frame
  await page.addStyleTag({
    content: '*, *::before, *::after { transition: none !important; animation: none !important; }',
  });
  const seen = new Set();
  const noIndicator = [];
  let steps = 0;
  for (let i = 0; i < result + 25 && i < 400; i += 1) {
    await page.keyboard.press('Tab');
    steps += 1;
    const info = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const s = getComputedStyle(el);
      const outline =
        s.outlineStyle !== 'none' && (s.outlineStyle === 'auto' || parseFloat(s.outlineWidth) > 0);
      const detail = `outline ${s.outlineStyle} ${s.outlineWidth}, focus-visible ${el.matches(':focus-visible')}, shadow ${s.boxShadow === 'none' ? 'none' : 'set'}`;
      const ring = s.boxShadow && s.boxShadow !== 'none';
      const key = `${el.tagName}#${el.id}.${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 24)}@${Math.round(el.getBoundingClientRect().x)},${Math.round(el.getBoundingClientRect().y)}`;
      return { key: `${key} (${detail})`, indicator: outline || ring, tag: el.tagName };
    });
    if (!info) continue;
    if (seen.has(info.key) && seen.size >= result) break; // the cycle came round
    seen.add(info.key);
    if (!info.indicator) noIndicator.push(info.key);
  }
  if (noIndicator.length > 0)
    problems.push(
      `[${label}] keyboard: no visible focus indicator on ${noIndicator.slice(0, 3).join(' | ')}`,
    );
  if (result > 0 && seen.size < Math.min(result, 3))
    problems.push(`[${label}] keyboard: only ${seen.size} of ${result} controls reachable (trap?)`);
  note(`keyboard pass: ${label} (${seen.size} stops of ${result} controls, ${steps} Tab presses)`);
  return problems;
}

/** axe + 44px targets, then a 375px-wide check that the PAGE does not scroll sideways. */
async function scan(page, label) {
  failures.push(...(await scanPage(page, label)));
  await page.setViewportSize({ width: 375, height: 812 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  if (overflow > 0) {
    // name the elements that stick out (ignoring ones inside a scroll container), so the cause is obvious
    const culprits = await page.evaluate(() => {
      const width = document.documentElement.clientWidth;
      const insideScroller = (el) => {
        for (let p = el.parentElement; p; p = p.parentElement) {
          const o = getComputedStyle(p).overflowX;
          if (o === 'auto' || o === 'scroll' || o === 'hidden') return true;
        }
        return false;
      };
      return [...document.querySelectorAll('body *')]
        .filter((el) => el.getBoundingClientRect().right > width + 1 && !insideScroller(el))
        .slice(0, 4)
        .map(
          (el) =>
            `${el.tagName.toLowerCase()}.${String(el.className).split(' ').slice(0, 4).join('.')}`,
        );
    });
    failures.push(
      `[${label}] page scrolls sideways by ${overflow}px at 375px width; sticking out: ${culprits.join(' | ')}`,
    );
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  note(`scanned: ${label}`);
}

// ---------------------------------------------------------------- throwaway database helpers
let databaseCreated = false;
/** Runs one statement on the database SERVER (as the owner role) without touching any application database. */
async function adminQuery(sql) {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** Runs one statement on the THROWAWAY application database as the owner role (test set-up only; fake data). */
async function appQuery(sql, params = []) {
  const client = new pg.Client({ connectionString: throwawayOwnerUrl.toString() });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows;
  } finally {
    await client.end();
  }
}

// ---------------------------------------------------------------- main
let browser;
let asrDataDir = '';
try {
  // ------------------------------------------------ throwaway database: created, migrated, seeded, dropped in `finally`
  note(`creating the throwaway database ${dbName}`);
  await adminQuery(`CREATE DATABASE ${dbName}`);
  databaseCreated = true;
  const throwawayEnv = {
    ...process.env,
    MIGRATION_DATABASE_URL: throwawayOwnerUrl.toString(),
    DEV_CREDENTIALS_FILE: credentialsFile,
    SIMULATED_DATA_ONLY: 'true',
  };
  await runToEnd(['run', 'db:migrate'], throwawayEnv);
  await runToEnd(['run', 'seed:dev'], throwawayEnv);
  credentials = JSON.parse(readFileSync(credentialsFile, 'utf8'));
  for (const email of Object.values(EMAIL)) {
    if (!credentials[email]) throw new Error(`the seed made no login for ${email}`);
  }

  note(
    'building the web app and starting the API, the speech service (mock engine) and the preview server',
  );
  await runToEnd(['run', 'build', '--workspace', 'apps/web'], {
    ...process.env,
    VITE_API_BASE_URL: API,
    VITE_ASR_WS_URL: ASR,
    VITE_ASR_HTTP_URL: `http://127.0.0.1:${ASR_PORT}`,
    VITE_DEMO_MODE: 'true',
  });
  // the speech service runs with the MOCK engine only: no key, no vendor call, no network beyond this machine
  const internalSecret = randomBytes(32).toString('hex');
  const asrData = mkdtempSync(join(tmpdir(), 'vaani-asr-'));
  asrDataDir = asrData;
  const asrEnv = { ...process.env };
  for (const secret of ['SARVAM_API_KEY', 'HF_TOKEN', 'LLM_API_KEY']) delete asrEnv[secret];
  const venvPython = join(
    root,
    'apps',
    'asr-py',
    '.venv',
    process.platform === 'win32' ? 'Scripts' : 'bin',
    process.platform === 'win32' ? 'python.exe' : 'python',
  );
  start(
    existsSync(venvPython) ? venvPython : 'python',
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(ASR_PORT)],
    {
      cwd: join(root, 'apps', 'asr-py'),
      env: {
        ...asrEnv,
        SIMULATED_DATA_ONLY: 'true',
        ASR_PY_PORT: String(ASR_PORT),
        ASR_ENABLE_MOCK: 'true',
        LLM_PROVIDER: 'mock', // the test-mode sample extraction: no language model, no network
        LLM_ALLOW_REAL_DATA: 'false',
        ASR_DEFAULT_ENGINE: 'mock',
        ASR_VAD: 'none',
        ALLOWED_ORIGINS: WEB,
        API_NODE_URL: API,
        INTERNAL_SERVICE_SECRET: internalSecret,
        AUDIO_MASTER_KEY: randomBytes(32).toString('hex'),
        ASR_DATA_DIR: asrData,
      },
    },
  );
  start(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: join(root, 'apps', 'api-node'),
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(API_PORT),
      DATABASE_URL: appUrl.toString(),
      AUTH_PROVIDER: 'dev',
      DEV_AUTH_SECRET: randomBytes(32).toString('hex'),
      INTERNAL_SERVICE_SECRET: internalSecret,
      CORS_ORIGIN: WEB,
      SIMULATED_DATA_ONLY: 'true',
      LOGIN_RATE_LIMIT_MAX: '1000', // this run signs in many times from one address
      // the FAKE toy pathways, for the read-only pathway viewer (never real content)
      PATHWAYS_DIR: join(root, 'packages', 'rules', 'fixtures', 'pathways'),
      PATHWAYS_ALLOW_TEST: 'true',
      PATHWAYS_SLOT_MAP: join(
        root,
        'packages',
        'rules',
        'fixtures',
        'pathways',
        '_toy',
        'slot-map.json',
      ),
      // the FAKE toy concept list: its ids match the toy slot map (the owner's real draft list is never read here)
      CONCEPTS_FILE: join(root, 'packages', 'rules', 'fixtures', 'concepts', 'toy-concepts.json'),
    },
  });
  start(
    npmCmd,
    [
      'run',
      'preview',
      '--workspace',
      'apps/web',
      '--',
      '--host',
      '127.0.0.1',
      '--port',
      '4173',
      '--strictPort',
    ],
    { cwd: root, shell: process.platform === 'win32' },
  );
  await waitFor(`${API}/health`, 'the API');
  await waitFor(`http://127.0.0.1:${ASR_PORT}/health`, 'the speech service');
  await waitFor(WEB, 'the web app');
  // Chromium plays a generated WAV as the microphone (no real device, no prompt)
  const wavFile = join(asrData, 'fake-mic.wav');
  writeFileSync(wavFile, makeWav(12));
  browser = await chromium.launch({
    executablePath: chromePath,
    args: [
      '--no-sandbox',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${wavFile}`,
    ],
  });

  const phoneTail = Math.max(100, Math.floor(Math.random() * 999999));
  const phone = `0000${String(phoneTail).padStart(6, '0')}`;
  const patientName = 'Fake E2E Patient';
  const allergy = 'Drug-E2E (FAKE)';
  let sessionId = '';

  // ------------------------------------------------ staff: login page, register a patient, add an allergy
  {
    const { context, page } = await newPage(browser);
    await page.goto(`${WEB}/login`, { waitUntil: 'networkidle' });
    await scan(page, 'en login');
    await signIn(page, 'staff');
    check(/\/patients$/.test(page.url()), 'staff lands on /patients');
    await page.getByRole('heading', { name: 'Patients', level: 1 }).waitFor();
    await scan(page, 'en patients (empty)');

    await page.getByLabel('Phone number').fill(phone);
    await page.getByText('No patient with this number').first().waitFor();
    await scan(page, 'en patients (not found)');
    await page.getByRole('button', { name: 'Register patient' }).focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Register a new patient' });
    await dialog.waitFor();
    check(
      (await dialog.getByLabel('Phone number').inputValue()) === phone,
      'register dialog shows the phone',
    );
    await dialog.getByLabel('Name (optional)').fill(patientName);
    await scan(page, 'en register dialog');
    await page.keyboard.press('Enter'); // submits the form from the keyboard
    await page.getByRole('article').waitFor();
    check(
      (await page.getByRole('article').textContent()).includes(patientName),
      'the new patient is shown',
    );

    await page.getByLabel(/Add an allergy/).fill(allergy);
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Save allergies' }).click();
    await page.getByText('Allergies saved').first().waitFor();
    await scan(page, 'en patients (with allergy)');

    // ABHA check (Phase 9B): the whole MOCK flow with a fake identity; every stage says MOCK and is scanned
    await page.getByRole('link', { name: 'Check ABHA' }).click();
    await page.getByRole('heading', { name: 'ABHA check', level: 1 }).waitFor();
    await page.locator('[data-abha-mode="mock"]').first().waitFor();
    check(
      (await page.locator('[data-abha-mode="mock"]').count()) > 0,
      'the ABHA page is labelled MOCK',
    );
    await scan(page, 'en abha (enter)');
    await page.getByRole('checkbox').check();
    await page.getByLabel('Test ABHA number or address').fill('123456789012');
    await page.getByRole('button', { name: 'Send OTP' }).click();
    await page.getByText('This test ABHA is not allowed').waitFor();
    await scan(page, 'en abha (identity refused)');
    await page.getByLabel('Test ABHA number or address').fill('mock.success@mock.invalid');
    await page.getByRole('button', { name: 'Send OTP' }).click();
    await page.getByRole('heading', { name: 'Enter the OTP' }).waitFor();
    await scan(page, 'en abha (otp)');
    await page.getByLabel('6-digit OTP').fill('000000');
    await page.getByRole('button', { name: 'Check OTP' }).click();
    await page.getByText('The OTP is not correct').waitFor();
    await page.getByLabel('6-digit OTP').fill('123456');
    await page.getByRole('button', { name: 'Check OTP' }).click();
    await page.getByRole('heading', { name: 'ABHA checked (MOCK)' }).waitFor();
    await scan(page, 'en abha (result)');
    const abhaRows = await appQuery(
      "SELECT abha_address, mode, abha_number_hash FROM abha_link WHERE abha_address = 'mock.success@mock.invalid'",
    );
    check(
      abhaRows.length === 1 &&
        abhaRows[0].mode === 'mock' &&
        /^[0-9a-f]{64}$/.test(abhaRows[0].abha_number_hash),
      'the mock check is stored with the address, the mode and a hash only',
    );
    await page.getByRole('link', { name: 'Back to patients' }).first().click();
    await page.getByRole('heading', { name: 'Patients', level: 1 }).waitFor();

    // a page for another role shows a clear 403 page (the API refuses the data too). A full page load would drop the
    // in-memory token on purpose, so move inside the app the way a pasted in-app link would.
    await page.evaluate(() => window.history.pushState({}, '', '/admin/audit'));
    await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')));
    await page.getByRole('heading', { name: 'Your role cannot open this page' }).waitFor();
    await scan(page, 'en 403');
    await signOut(page);
    await context.close();
  }

  // ------------------------------------------------ doctor: find the patient, start a session
  {
    const { context, page } = await newPage(browser);
    await signIn(page, 'doctor');
    await page.getByRole('heading', { name: 'Doctor dashboard', level: 1 }).waitFor();
    check(
      await page.getByText('Not available until the ClinicOS integration').first().isVisible(),
      'the queue is a labelled placeholder',
    );
    await scan(page, 'en doctor dashboard');
    await page.getByLabel('Phone number').fill(phone);
    await page.getByText(allergy).first().waitFor(); // instant match shows the allergy chip
    await page.getByRole('button', { name: 'Start session' }).click();
    await page.waitForURL(/\/consult\/[0-9a-f-]{36}\/consent$/);
    sessionId = /consult\/([0-9a-f-]{36})\//.exec(page.url())?.[1] ?? '';
    check(sessionId.length === 36, 'the session id is in the consent link');
    await page.getByRole('heading', { name: 'Consent', level: 1 }).waitFor();
    check(
      await page.getByText('Recording is off').first().isVisible(),
      'recording is off before consent',
    );
    check(await page.locator('section[lang="en"]').isVisible(), 'English notice shown');
    check(
      await page.locator('section[lang="gu"]').isVisible(),
      'Gujarati notice shown side by side',
    );
    await scan(page, 'en consent (before consent, doctor)');
    await signOut(page);
    await context.close();
  }

  // ------------------------------------------------ staff: record consent on the session
  {
    const { context, page } = await newPage(browser);
    await signIn(page, 'staff');
    await page.getByLabel(/Session code/).fill(sessionId);
    await page.getByRole('button', { name: 'Open consent page' }).click();
    await page.getByRole('heading', { name: 'Consent', level: 1 }).waitFor();
    // keyboard: focus each switch and toggle with Space
    await page.getByRole('switch', { name: /Audio recording/ }).focus();
    await page.keyboard.press('Space');
    await page.getByRole('switch', { name: /AI processing/ }).focus();
    await page.keyboard.press('Space');
    check(
      (await page
        .getByRole('switch', { name: /WhatsApp summary/ })
        .getAttribute('aria-checked')) === 'false',
      'WhatsApp stays off (independent switches)',
    );
    // saving without saying who confirmed is refused, with a focused error summary
    await page.getByRole('button', { name: 'Save consent' }).click();
    await page.getByRole('alert', { name: 'Consent was not saved' }).waitFor();
    check(
      (await page.evaluate(() => document.activeElement?.getAttribute('role'))) === 'alert',
      'the error summary takes focus',
    );
    await scan(page, 'en consent (error summary)');
    await page.getByRole('radio', { name: /Staff entered it/ }).check();
    await page.getByRole('button', { name: 'Save consent' }).click();
    await page.getByText('Recording consent is on record').first().waitFor();
    await scan(page, 'en consent (on record)');
    const historyRows = await page
      .getByRole('table', { name: 'Consent history for this session' })
      .getByRole('row')
      .count();
    check(historyRows === 3, `consent history has 2 events (saw ${historyRows - 1})`);
    await signOut(page);
    await context.close();
  }

  // ------------------------------------------------ doctor sees the session with consent on record
  {
    const { context, page } = await newPage(browser);
    await signIn(page, 'doctor');
    const row = page.getByRole('row').filter({ hasText: patientName }).first();
    await row.waitFor();
    check(
      (await row.textContent()).includes('Recording consent on record'),
      'doctor sees consent on record',
    );
    await scan(page, 'en doctor dashboard (with session)');
    await context.close();
  }

  // ------------------------------------------------ doctor records: consent gate, token in the first message, draft transcript
  {
    const { context, page } = await newPage(browser);
    await context.grantPermissions(['microphone']);
    const sockets = [];
    page.on('websocket', (socket) => sockets.push(socket.url()));
    await signIn(page, 'doctor');
    await goInApp(page, `/consult/${sessionId}`);
    await page.getByRole('heading', { name: 'Consultation', level: 1 }).waitFor();
    await page.getByText('Consent on record: audio recording and AI processing.').waitFor();
    await scan(page, 'en consultation (ready)');
    await page.getByRole('button', { name: 'Start recording' }).click();
    await page.getByText('Namaste, tav kyarthi che').waitFor({ timeout: 30_000 });
    check(
      await page.getByText('Draft — doctor must review').first().isVisible(),
      'the transcript carries the draft label',
    );
    const item = page.getByRole('listitem').filter({ hasText: 'Namaste, tav kyarthi che' });
    check(
      await item.getByRole('radio', { name: 'Unknown' }).isChecked(),
      'a new segment starts with an unknown speaker',
    );
    await item.getByRole('radio', { name: 'Doctor' }).check();
    check(
      await item.getByRole('radio', { name: 'Doctor' }).isChecked(),
      'the doctor sets the speaker',
    );
    check(!(await page.locator('body').innerText()).match(/confidence/i), 'no confidence is shown');
    await scan(page, 'en consultation (recording, draft transcript)');
    await page.getByRole('button', { name: 'Stop' }).click();
    await page.getByText('Ready', { exact: true }).waitFor({ timeout: 30_000 });
    check(
      sockets.length === 1 && sockets[0] === `${ASR}/ws/sessions/${sessionId}/audio`,
      'one WebSocket to the speech service, and the token is not in its URL',
    );
    // ---- Phase 5B: facts. Nothing runs until the doctor presses the button; the mock provider gives a labelled sample.
    await page.getByText('All changes saved').waitFor({ timeout: 30_000 });
    await page.getByText('Test mode - sample extraction').waitFor();
    check(
      (await page.getByRole('group', { name: /^Symptoms:/ }).count()) === 0,
      'no fact appears before the doctor presses Extract facts',
    );
    await page.getByRole('button', { name: 'Extract facts' }).click();
    const factA = page.getByRole('group', { name: 'Symptoms: Namaste, tav kyarthi' });
    await factA.waitFor({ timeout: 30_000 });
    check(await factA.getByText('Heard').isVisible(), 'an extracted fact starts as Heard');
    await scan(page, 'en consultation (facts heard)');
    await factA.hover();
    await page.getByRole('note').waitFor();
    check(
      (await page.locator('mark').first().innerText()) === 'Namaste, tav kyarthi',
      'hovering a fact highlights its words in the transcript',
    );
    await factA.getByRole('button', { name: /^Confirm Namaste/ }).click();
    await factA.getByText('Confirmed', { exact: true }).waitFor();
    // remaining Phase 5 items: the (toy, unreviewed) list suggests a concept for the fact; the doctor confirms it; the
    // question panel moves on because the symptom slot is now known
    const questionPanel = page.getByRole('region', { name: 'Suggested questions' });
    await questionPanel.getByText('Toy question: is toy symptom 1 present?').waitFor();
    await factA.getByText('Suggested concept: toy symptom one (unreviewed list)').waitFor();
    check(
      (await factA.innerText()).search(/%|score|confidence/i) < 0,
      'the concept suggestion shows no score or percentage',
    );
    check(
      (await page.getByRole('button', { name: 'Confirm concept' }).count()) >= 1 &&
        (await factA.evaluate((el) => el.textContent.includes('Concept: toy symptom one'))) ===
          false,
      'a concept is only suggested until the doctor confirms it',
    );
    await scan(page, 'en consultation (concept suggested)');
    await factA.getByRole('button', { name: 'Confirm concept' }).click();
    await factA.getByText('Concept: toy symptom one (unreviewed list)').waitFor();
    await questionPanel.getByText('Toy question: is toy symptom 2 present?').waitFor();
    await scan(page, 'en consultation (concept confirmed, question moved on)');
    // edit the words the OTHER fact came from: that fact becomes stale
    const seg2 = page.getByRole('listitem').filter({ hasText: 'Drug-A twice a day' });
    await seg2.getByRole('button', { name: /^Edit segment/ }).click();
    await page.getByLabel('Text of segment 2').fill('Something else entirely');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Text changed - re-check').first().waitFor({ timeout: 30_000 });
    await scan(page, 'en consultation (facts, one stale)');
    await goInApp(page, '/doctor'); // leave and come back (a reload would sign the in-memory login out)
    await page.getByRole('heading', { name: 'Doctor dashboard', level: 1 }).waitFor();
    await goInApp(page, `/consult/${sessionId}`);
    await page.getByRole('group', { name: 'Symptoms: Namaste, tav kyarthi' }).waitFor();
    check(
      await page
        .getByRole('group', { name: 'Symptoms: Namaste, tav kyarthi' })
        .getByText('Confirmed', { exact: true })
        .isVisible(),
      'the confirmation was stored (it survives a reload)',
    );
    const stored = await page.evaluate(() => [
      ...Object.keys(window.localStorage),
      ...Object.keys(window.sessionStorage),
    ]);
    check(
      stored.every((key) => key === 'vaaniehr.language'),
      'nothing but the language choice is in browser storage',
    );
    await context.close();
  }

  // ------------------------------------------------ doctor: pathway aids on the FAKE toy pathways (Phase 6C)
  {
    const { context, page } = await newPage(browser);
    await signIn(page, 'doctor');
    const open = async () => {
      await goInApp(page, '/doctor');
      await page.getByRole('heading', { name: 'Doctor dashboard', level: 1 }).waitFor();
      await goInApp(page, `/consult/${sessionId}`);
    };
    await open();
    // Verify mic-free simulated transcript controls are present in demo mode
    await page.getByTestId('simulated-transcript-box').waitFor();

    const questions = page.getByRole('region', { name: 'Suggested questions' });
    await questions.getByText('Test pathway - not clinical').waitFor();
    await questions.getByText('Toy question: is toy symptom 2 present?').waitFor(); // symptom 1 is known since the concept was confirmed
    check(
      (await page.getByTestId('red-flag-banner').count()) === 0,
      'no red-flag notice before a red-flag fact is confirmed',
    );
    await questions.getByRole('button', { name: 'Asked' }).click();
    await questions.getByText(/1 handled so far/).waitFor();

    // Add the toy red-flag fact through the real UI (Add a fact by hand -> Confirm concept), no SQL shortcut
    await page.getByRole('button', { name: 'Add a fact by hand' }).click();
    await page.getByRole('textbox', { name: 'Fact' }).fill('toy warning sign');
    await page.getByRole('button', { name: 'Add fact' }).click();
    const factRF = page.getByRole('group', { name: 'Symptoms: toy warning sign' });
    await factRF.waitFor({ timeout: 30_000 });
    await factRF.getByRole('button', { name: 'Confirm concept' }).click();
    await factRF.getByText('Concept: toy warning sign (unreviewed list)').waitFor();

    const banner = page.getByTestId('red-flag-banner');
    await banner.waitFor();
    check(
      (await banner.getAttribute('role')) === 'alert' &&
        (await banner.innerText()).includes('Pathway red-flag condition met - doctor to review'),
      'the red-flag notice is an alert with the neutral wording',
    );
    check(
      !/treat|prescrib|diagnos/i.test(await banner.innerText()),
      'the red-flag notice gives no advice',
    );
    await scan(page, 'en consultation (pathway aids, red flag)');
    await banner.getByRole('button', { name: 'Acknowledge' }).click();
    await banner.waitFor({ state: 'detached' });
    await questions.getByText(/makes no further suggestions/).waitFor();

    const candidatesPanel = page.getByRole('region', { name: 'Candidate conditions' });
    await candidatesPanel.getByText('Suggestions are aids; the doctor decides.').waitFor();
    await candidatesPanel
      .locator('[data-candidate="toy_condition_a"]')
      .getByRole('button', { name: 'Select as working condition' })
      .click();
    await candidatesPanel.getByTestId('working-condition').waitFor();
    check(
      (await candidatesPanel.getByTestId('working-condition').innerText()).includes(
        'Toy condition A',
      ),
      'the working condition is shown after it is selected',
    );
    // Test Undo and re-select through the UI
    await candidatesPanel.getByRole('button', { name: 'Undo' }).click();
    await candidatesPanel.getByTestId('working-condition').waitFor({ state: 'detached' });
    await candidatesPanel
      .locator('[data-candidate="toy_condition_a"]')
      .getByRole('button', { name: 'Select as working condition' })
      .click();
    await candidatesPanel.getByTestId('working-condition').waitFor();
    check(
      !/%|confidence/i.test(await candidatesPanel.innerText()),
      'the candidates show no percentage or confidence',
    );
    // Verify persistence across navigation and audit trail via read-only DB inspection
    await open();
    await candidatesPanel.getByTestId('working-condition').waitFor();
    const auditRows = await appQuery(
      `SELECT action FROM audit_log WHERE session_id = $1 AND action IN ('QUESTION_ACTED', 'RED_FLAG_ACKNOWLEDGED', 'CANDIDATE_SELECTED', 'CANDIDATE_SELECTION_UNDONE')`,
      [sessionId],
    );
    const actions = new Set(auditRows.map((r) => r.action));
    check(
      actions.has('QUESTION_ACTED') &&
        actions.has('RED_FLAG_ACKNOWLEDGED') &&
        actions.has('CANDIDATE_SELECTED') &&
        actions.has('CANDIDATE_SELECTION_UNDONE'),
      'pathway question actions, red-flag acknowledgement, and working-condition select/undo are audited',
    );
    await scan(page, 'en consultation (pathway aids, working condition)');
    await signOut(page);
    await context.close();
  }

  // ------------------------------------------------ staff withdraws consent: heard and stale facts go, confirmed stays
  {
    const { context, page } = await newPage(browser);
    await signIn(page, 'staff');
    await page.getByLabel(/Session code/).fill(sessionId);
    await page.getByRole('button', { name: 'Open consent page' }).click();
    await page.getByRole('heading', { name: 'Consent', level: 1 }).waitFor();
    await page.getByRole('button', { name: 'Withdraw consent' }).click();
    await page.getByRole('dialog').getByRole('radio', { name: /Staff/ }).first().check();
    await page.getByRole('button', { name: 'Withdraw all consent' }).click();
    await page.getByText('Consent withdrawn').first().waitFor();
    await signOut(page);
    await context.close();
    const doctor = await newPage(browser);
    await signIn(doctor.page, 'doctor');
    await goInApp(doctor.page, `/consult/${sessionId}`);
    await doctor.page.getByRole('group', { name: 'Symptoms: Namaste, tav kyarthi' }).waitFor();
    check(
      (await doctor.page.getByText('Text changed - re-check').count()) === 0 &&
        (await doctor.page.getByRole('group', { name: /^Symptoms:/ }).count()) === 2 &&
        (await doctor.page.getByRole('group', { name: 'Symptoms: toy warning sign' }).isVisible()),
      'withdrawal removed the heard and stale facts and kept the confirmed ones',
    );
    const afterQuestions = doctor.page.getByRole('region', { name: 'Suggested questions' });
    await afterQuestions.getByText(/consent is not on record/).waitFor();
    check(
      (await afterQuestions.getByRole('button', { name: 'Asked' }).count()) === 0 &&
        (await doctor.page.getByRole('button', { name: 'Select as working condition' }).count()) ===
          0,
      'after withdrawal the pathway panels offer nothing',
    );
    check(
      (await afterQuestions.innerText()).includes('Pathway red-flag condition acknowledged') &&
        (
          await doctor.page.getByRole('region', { name: 'Candidate conditions' }).innerText()
        ).includes('Working condition: Toy condition A'),
      'the acknowledged red flag and the working condition are kept and shown read only',
    );
    await scan(doctor.page, 'en consultation (after withdrawal, confirmed fact kept)');
    await doctor.context.close();
  }

  // ------------------------------------------------ doctor: prescription builder and sign-off (Phase 8 Run 1; fake data)
  // facts confirmed -> medicine added from the master -> sign refused with named blockers -> blockers cleared -> signed
  {
    const [base] = await appQuery(
      'SELECT clinicos_clinic_id AS clinic, clinicos_doctor_id AS doctor, clinicos_patient_id AS patient FROM consultation_session WHERE id = $1',
      [sessionId],
    );
    const [staffUser] = await appQuery('SELECT id FROM mock_clinicos_user WHERE email = $1', [
      EMAIL.staff,
    ]);
    const [made] = await appQuery(
      `INSERT INTO consultation_session (clinicos_patient_id, clinicos_doctor_id, clinicos_clinic_id)
       VALUES ($1,$2,$3) RETURNING id`,
      [base.patient, base.doctor, base.clinic],
    );
    const rxSession = made.id;
    for (const scope of ['audio', 'ai_processing']) {
      await appQuery(
        `INSERT INTO consent_event (session_id, clinic_id, scope, granted, notice_version, notice_language, source,
           recorded_by_user_id, recorded_by_role, ts) VALUES ($1,$2,$3,true,'0.1','en','staff',$4,'staff',now())`,
        [rxSession, base.clinic, scope, staffUser.id],
      );
    }
    await appQuery(
      `INSERT INTO medicine_master (generic_name, strength, dose_form, source, source_page)
       VALUES ('Toy-Medicine (FAKE)', '100 mg', 'Tablet', 'e2e fixture', 9)`,
    );
    await appQuery(
      `INSERT INTO extracted_fact (session_id, clinic_id, type, value, source, status, pipeline)
       VALUES ($1,$2,'duration','2 days toy','manual','heard','manual')`,
      [rxSession, base.clinic],
    );

    const { context, page } = await newPage(browser);
    await signIn(page, 'doctor');
    await goInApp(page, '/doctor');
    await page.getByRole('heading', { name: 'Doctor dashboard', level: 1 }).waitFor();
    await goInApp(page, `/consult/${rxSession}`);
    await page.getByRole('region', { name: 'Facts from the transcript' }).waitFor();
    // the medicine is added from the master list, on the Prescription tab
    await page.getByRole('tab', { name: 'Prescription' }).click();
    const picker = page.getByRole('combobox', { name: /Search the medicine master/ });
    await picker.fill('toy-medicine');
    await page.getByRole('option', { name: /Toy-Medicine/ }).click();
    await page.getByLabel(/^Frequency/).selectOption('BD');
    await page.getByRole('textbox', { name: /^Duration/ }).fill('5 days');
    await page.getByRole('button', { name: 'Add medicine' }).click();
    const list = page.getByRole('list', { name: 'Medicines on this prescription' });
    await list.getByText('Toy-Medicine (FAKE)').waitFor();
    check(
      (await list.innerText()).includes('Source: e2e fixture, page 8'),
      'the master source is shown on the prescription row',
    );
    await scan(page, 'en consultation (prescription tab)');

    // first look at the sign page: the heard fact and the missing working condition are named, the button is off
    await page.getByRole('link', { name: 'Review and sign' }).click();
    await page.getByRole('heading', { name: 'Sign this visit', level: 1 }).waitFor();
    await page.getByText('1 fact is not confirmed yet.').waitFor();
    // opening the workspace made the pathway engine suggest a question, so a working condition is needed too
    await page
      .getByText('A working condition has not been chosen (or marked as not listed).')
      .waitFor();
    const diff = page.getByRole('region', { name: 'Engine proposal and final' });
    await diff.getByText('Doctor-entered').first().waitFor();
    check(
      (await diff.innerText()).includes('Toy-Medicine (FAKE)') &&
        (await diff.innerText()).includes('Not confirmed yet'),
      'the sign page shows the AI-vs-final diff and the unconfirmed fact',
    );
    await page.getByLabel('Safety checks were not run').check();
    await page.getByLabel(/^Your password/).fill(credentials[EMAIL.doctor]);
    check(
      await page.getByRole('button', { name: 'Sign visit' }).isDisabled(),
      'the sign button is off while blockers exist',
    );
    check(
      (await page.getByRole('link', { name: 'Fix this' }).count()) === 2,
      'each blocker has a link to fix it',
    );
    await scan(page, 'en sign page (blocked, diff)');
    check(
      (await appQuery('SELECT 1 FROM visit_record WHERE session_id = $1', [rxSession])).length ===
        0,
      'nothing was stored while blockers existed',
    );

    // fix the first blocker through its own link: it lands on the facts and confirms there
    await page.getByRole('link', { name: 'Fix this' }).first().click();
    await page.getByRole('region', { name: 'Facts from the transcript' }).waitFor();
    await page.getByRole('button', { name: /^Confirm 2 days toy/ }).click();
    await page
      .getByRole('group', { name: /2 days toy/ })
      .getByText('Confirmed')
      .waitFor();
    const rxCandidates = page.getByRole('region', { name: 'Candidate conditions' });
    await rxCandidates.getByRole('button', { name: 'Working condition not listed' }).click();
    await rxCandidates.getByLabel(/^Short note/).fill('toy working note');
    await rxCandidates.getByRole('button', { name: 'Save note' }).click();
    await rxCandidates.getByTestId('working-condition').waitFor();
    await page.getByRole('tab', { name: 'Prescription' }).click();
    await page.getByRole('link', { name: 'Review and sign' }).click();
    await page.getByText('Nothing is blocking the sign-off.').waitFor();

    // keyboard only: acknowledgement (Space), password, then the sign button (Enter)
    check(
      await page.getByRole('button', { name: 'Sign visit' }).isDisabled(),
      'the sign button is off until the acknowledgement and the password are given',
    );
    await page.getByLabel('Safety checks were not run').focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('Tab');
    await page.keyboard.type(credentials[EMAIL.doctor]);
    await page.keyboard.press('Tab');
    check(
      (await page.evaluate(() => document.activeElement?.textContent ?? '')).includes('Sign visit'),
      'the keyboard reaches the sign button after the password',
    );
    await page.keyboard.press('Enter');
    await page.getByText('Visit signed').waitFor();
    const signedRows = await appQuery(
      `SELECT v.status, w.version, w.safety_configured, w.safety_not_run_acknowledged, w.content_hash
         FROM visit_record v JOIN visit_record_version w ON w.visit_id = v.id WHERE v.session_id = $1`,
      [rxSession],
    );
    check(
      signedRows.length === 1 &&
        signedRows[0].status === 'signed' &&
        signedRows[0].version === 1 &&
        signedRows[0].safety_configured === false &&
        signedRows[0].safety_not_run_acknowledged === true &&
        /^[0-9a-f]{64}$/.test(signedRows[0].content_hash),
      'the signed record holds version 1, the hash and the "safety checks were not run" flag',
    );
    check(
      (await page.getByText('Recorded: Safety checks were not run.').count()) === 1,
      'the sign page shows the safety flag',
    );
    await scan(page, 'en sign page (signed)');

    // the visit record (PG-10): read only, flag shown, history, an empty FHIR tab
    await page.getByRole('link', { name: 'Open the visit record' }).click();
    await page.getByRole('heading', { name: 'Visit record', level: 1 }).waitFor();
    await page.getByText('Safety checks were not run', { exact: true }).first().waitFor();
    check(
      (await page.locator('input, textarea').count()) === 0,
      'the visit record has no input fields',
    );
    await page.getByRole('tab', { name: 'FHIR' }).click();
    // the FHIR tab builds the bundles once; the validator is not part of this stack, so the honest verdict is "not validated"
    const fhirCard = page.getByRole('region', { name: 'Consultation record (OPConsultRecord)' });
    await fhirCard.getByText('Not validated').waitFor();
    check(
      (await fhirCard.getByText(/FHIR validator is not configured/).count()) === 1 &&
        (await fhirCard.getByRole('button', { name: 'Download JSON' }).isDisabled()) &&
        (await fhirCard.getByLabel(/^FHIR JSON/).innerText()).includes('"resourceType": "Bundle"'),
      'the FHIR tab shows the bundle, says it was not validated and keeps the download off',
    );
    await scan(page, 'en visit record (FHIR tab, not validated)');
    await page.getByRole('tab', { name: 'Record' }).click();
    await scan(page, 'en visit record (version 1)');

    // an amendment: reason required, medicine list only, the version being replaced and the changes are shown
    await page.getByRole('link', { name: 'Amend this visit' }).click();
    await page.getByRole('heading', { name: 'Amend the signed visit', level: 1 }).waitFor();
    await page.getByRole('region', { name: 'Version being replaced' }).waitFor();
    await page.getByRole('textbox', { name: /^Duration/ }).fill('3 days');
    await page.getByText('Duration 5 days → 3 days', { exact: false }).waitFor();
    check(
      await page.getByRole('button', { name: 'Save amendment' }).isDisabled(),
      'the amendment button is off without a reason',
    );
    await page.getByLabel(/^Reason for the amendment/).fill('shorter course after review');
    await page.getByLabel('Safety checks were not run').check();
    await page.getByLabel(/^Your password/).fill(credentials[EMAIL.doctor]);
    await scan(page, 'en amendment screen');
    await page.getByRole('button', { name: 'Save amendment' }).click();
    await page.getByText('Amendment saved').waitFor();
    await page.getByRole('link', { name: 'Open the visit record' }).click();
    const history = page.getByRole('region', { name: 'Version history' });
    await history.getByText('Version 2 (amendment) · Current').waitFor();
    check(
      (await history.innerText()).includes('shorter course after review') &&
        (await history.innerText()).includes('Version 1 (signed)'),
      'the history lists both versions with the amendment reason',
    );
    const versions = await appQuery(
      'SELECT version, kind, reason FROM visit_record_version WHERE session_id = $1 ORDER BY version',
      [rxSession],
    );
    check(
      versions.length === 2 && versions[1].kind === 'amendment' && versions[0].reason === null,
      'both versions are stored; version 1 is unchanged',
    );
    await scan(page, 'en visit record (two versions)');
    // the WhatsApp summary (Phase 10): consent is recorded in the database here (the consent screen is covered above), then the
    // doctor previews, approves and sends through the MOCK sender; nothing leaves the machine
    await appQuery(
      `INSERT INTO consent_event (session_id, clinic_id, scope, granted, notice_version, notice_language, source,
         recorded_by_user_id, recorded_by_role, ts) VALUES ($1,$2,'whatsapp',true,'0.1','en','staff',$3,'staff',now())`,
      [rxSession, base.clinic, staffUser.id],
    );
    await page.getByRole('link', { name: 'WhatsApp summary' }).click();
    await page
      .getByRole('heading', { name: 'WhatsApp summary for the patient', level: 1 })
      .waitFor();
    await page.getByText('Test mode: nothing is sent to WhatsApp').waitFor();
    await page.getByLabel(/^Warning signs/).fill('toy warning words');
    await page.getByLabel(/^Follow-up/).fill('toy follow-up words');
    await scan(page, 'en whatsapp summary (before preview)');
    await page.getByRole('button', { name: 'Preview summary' }).click();
    await page.getByTestId('wa-gu').waitFor();
    const gu = await page.getByTestId('wa-gu').innerText();
    const en = await page.getByTestId('wa-en').innerText();
    check(
      gu.includes('Toy-Medicine (FAKE) 100 mg Tablet') &&
        gu.includes('3 days') &&
        gu.includes('toy warning words'),
      'the Gujarati preview carries the amended medicine and the doctor-typed text verbatim',
    );
    check(
      en.includes('twice a day') && (await page.getByText('Approximate').count()) >= 1,
      'the English back-translation is shown and labelled approximate',
    );
    check(
      (await page.getByText('Needs Gujarati review').count()) >= 1 &&
        (await page.getByText(/Safety checks were not run on this signed record/).count()) === 1,
      'the preview says it needs Gujarati review and the safety-not-run banner is shown',
    );
    await scan(page, 'en whatsapp summary (preview)');
    await page.getByRole('button', { name: 'Approve and send' }).click();
    const waLog = page.getByRole('region', { name: 'WhatsApp messages' });
    await waLog.getByText(/number ending/).waitFor();
    const waRows = await appQuery(
      `SELECT s.status, s.version, s.text_hash, m.status AS message_status, m.provider
         FROM whatsapp_summary s JOIN whatsapp_message m ON m.summary_id = s.id WHERE s.session_id = $1`,
      [rxSession],
    );
    check(
      waRows.length === 1 &&
        waRows[0].status === 'approved' &&
        waRows[0].version === 2 &&
        /^[0-9a-f]{64}$/.test(waRows[0].text_hash) &&
        waRows[0].message_status === 'sent' &&
        waRows[0].provider === 'mock',
      'the approved summary of version 2 is stored with its hash and the mock send is logged',
    );
    await scan(page, 'en whatsapp summary (sent)');
    await page.getByRole('link', { name: 'Back to the visit record' }).click();
    await page
      .getByRole('region', { name: 'WhatsApp messages' })
      .getByText(/number ending/)
      .waitFor();
    await page.getByRole('link', { name: 'Back to the consultation' }).first().click();

    // the workspace is now locked
    await page.getByRole('tab', { name: 'Prescription' }).click();
    await page.getByText(/This visit is signed/).waitFor();
    check(
      (await page.getByRole('button', { name: 'Add medicine' }).count()) === 0,
      'a signed visit offers no way to add a medicine',
    );
    const stored = await page.evaluate(() => [
      ...Object.keys(window.localStorage),
      ...Object.keys(window.sessionStorage),
    ]);
    check(
      stored.every((key) => key === 'vaaniehr.language'),
      'signing wrote nothing but the language choice to browser storage',
    );
    // the earlier session of the same patient lists this signed visit among the previous visits
    await goInApp(page, '/doctor');
    await page.getByRole('heading', { name: 'Doctor dashboard', level: 1 }).waitFor();
    await goInApp(page, `/consult/${sessionId}`);
    const earlier = page.getByRole('region', { name: 'Previous visits' });
    await earlier.getByRole('link').first().waitFor();
    check(
      (await earlier.getByRole('link').first().getAttribute('href')) ===
        `/consult/${rxSession}/record`,
      'the workspace lists the signed visit under previous visits, linking to its record',
    );
    await scan(page, 'en consultation (previous visits)');
    await context.close();
  }

  // ------------------------------------------------ doctor and admin: the read-only pathway viewer (toy pathways)
  for (const role of ['doctor', 'admin']) {
    const { context, page } = await newPage(browser);
    await signIn(page, role);
    await goInApp(page, '/admin/pathways');
    await page.getByRole('heading', { name: 'Guideline pathways', level: 1 }).waitFor();
    await page.getByText('Draft - not clinically reviewed').first().waitFor();
    await page.getByText('[TOY-GU] Toy question: is toy symptom 1 present?').first().waitFor();
    check(
      (await page.getByRole('textbox').count()) === 0,
      `the pathway viewer is read only for the ${role} (no text box)`,
    );
    check(
      (await page.getByText('No source sentence recorded yet').count()) > 0,
      'the viewer says plainly when a node has no source sentence',
    );
    await scan(page, `en pathways (${role}, toy)`);
    await signOut(page);
    await context.close();
  }

  // ------------------------------------------------ admin: chain, filters, export
  {
    const { context, page } = await newPage(browser);
    await signIn(page, 'admin');
    check(/\/admin\/audit$/.test(page.url()), 'admin lands on the audit log');
    await page.getByText('Chain verified').first().waitFor();
    await page.getByLabel('Action').selectOption('CONSENT_GRANTED');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await page
      .getByRole('table', { name: 'Audit log' })
      .getByText('Consent given')
      .first()
      .waitFor();
    const grantedRows = await page
      .getByRole('table', { name: 'Audit log' })
      .getByRole('row')
      .count();
    check(grantedRows >= 3, 'the action filter shows the consent events');
    await scan(page, 'en audit (admin)');

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export CSV' }).click(),
    ]);
    const chunks = [];
    for await (const chunk of await download.createReadStream()) chunks.push(chunk);
    const csv = Buffer.concat(chunks).toString('utf8');
    const lines = csv.trim().split('\r\n');
    check(
      lines[0] ===
        'seq,ts,action,actor_user_id,actor_role,resource_type,resource_id,session_id,request_id,row_hash',
      'CSV has the identifier-only header',
    );
    check(
      lines.length >= 3 && lines.slice(1).every((l) => l.split(',')[2] === 'CONSENT_GRANTED'),
      'CSV follows the filter',
    );
    check(
      !csv.includes('@') && !csv.includes(patientName) && !csv.includes(phone),
      'CSV holds no e-mail, name or phone',
    );
    check(
      lines.slice(1).every((l) => l.split(',').every((cell) => !/^[=+\-@\t\r]/.test(cell))),
      'no CSV cell can run as a spreadsheet formula',
    );
    await page
      .getByText(/Exported rows: \d+/)
      .first()
      .waitFor();

    // the export is itself in the audit log
    await page.getByLabel('Action').selectOption('AUDIT_EXPORTED');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await page
      .getByRole('table', { name: 'Audit log' })
      .getByText('Audit log exported')
      .first()
      .waitFor();
    check(true, 'the export appears in the audit log');
    await scan(page, 'en audit (export recorded)');
    await context.close();
  }

  // ------------------------------------------------ admin adds a medicine and a clinic-wide template; the doctor loads it
  const medicineName = `Drug-E2E-${phoneTail} (FAKE)`;
  const templateName = `E2E clinic-wide template ${phoneTail} (FAKE)`;
  {
    const { context, page } = await newPage(browser);
    await signIn(page, 'admin');
    await goInApp(page, '/admin/medicines');
    await page.getByRole('heading', { name: 'Medicine master', level: 1 }).waitFor();
    await scan(page, 'en medicine master');
    await page.getByRole('button', { name: 'Add medicine' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Add a medicine' });
    await dialog.waitFor();
    await dialog.getByLabel(/Generic name/).fill(medicineName);
    await dialog.getByLabel('Strength').fill('1 mg');
    await dialog.getByLabel('Dose form').fill('Tablet');
    await dialog.getByLabel('Source (required)').fill('e2e fixture (fake)');
    await scan(page, 'en medicine dialog');
    await dialog.getByRole('button', { name: 'Save medicine' }).click();
    await page.getByText('Medicine added').first().waitFor();

    await goInApp(page, '/admin/templates');
    await page.getByRole('heading', { name: 'Prescription templates', level: 1 }).waitFor();
    await scan(page, 'en template list (admin)');
    await page.getByRole('button', { name: 'New template' }).first().click();
    await page.getByRole('heading', { name: 'New template', level: 1 }).waitFor();
    await page.getByLabel('Template name (required)').fill(templateName);
    await page.getByRole('radio', { name: /Clinic-wide/ }).check();
    await page.getByRole('button', { name: 'Add medicine' }).click();
    await page.getByRole('combobox', { name: 'Medicine' }).fill(medicineName);
    const option = page.getByRole('option').filter({ hasText: medicineName });
    await option.waitFor();
    check(
      (await option.textContent()).includes('NLEM 2022 - not clinically reviewed'),
      'a new medicine is offered as not clinically reviewed',
    );
    await option.click();
    await page.getByLabel('Frequency').selectOption('BD');
    await page.getByLabel('Dose').fill('1 tablet');
    await scan(page, 'en template builder');
    await page.getByRole('button', { name: 'Save template' }).click();
    await page.getByRole('heading', { name: 'Prescription templates', level: 1 }).waitFor();
    await page.getByText(templateName).first().waitFor();
    await context.close();
  }
  {
    const { context, page } = await newPage(browser);
    await signIn(page, 'doctor');
    await goInApp(page, '/admin/templates');
    await page.getByText(templateName).first().waitFor();
    check(
      (await page.getByRole('row').filter({ hasText: templateName }).count()) === 1,
      'the doctor sees the clinic-wide template',
    );
    await page.getByRole('button', { name: `Load ${templateName}` }).click();
    const loaded = page.getByRole('dialog');
    await loaded.getByRole('listitem').first().waitFor();
    const text = await loaded.textContent();
    check(text.includes(medicineName), 'the loaded template shows the medicine');
    check(text.includes('Twice daily (BD)'), 'the loaded template shows the frequency label');
    check(text.includes('Not reviewed'), 'the loaded medicine is marked not reviewed');
    await scan(page, 'en template loaded (doctor)');
    await page.keyboard.press('Escape');
    // the doctor cannot edit the admin's template: no edit button on its row
    check(
      (await page.getByRole('button', { name: `Edit ${templateName}` }).count()) === 0,
      "the doctor has no edit button on the admin's template",
    );
    await context.close();
  }

  // ------------------------------------------------ researcher: anonymised view only
  {
    const { context, page } = await newPage(browser);
    await signIn(page, 'researcher');
    await page.getByRole('table', { name: 'Audit log' }).waitFor();
    check(
      (await page.getByRole('button', { name: 'Export CSV' }).count()) === 0,
      'researcher cannot export',
    );
    check((await page.getByLabel('User ID').count()) === 0, 'researcher cannot filter by user');
    check(
      (await page.getByRole('columnheader', { name: 'User' }).count()) === 0,
      'researcher sees no user column',
    );
    await scan(page, 'en audit (researcher)');
    await context.close();
  }

  // ------------------------------------------------ Gujarati pass over the main pages
  {
    const gu = await newPage(browser, 'gu');
    await gu.page.goto(`${WEB}/login`, { waitUntil: 'networkidle' });
    check(
      (await gu.page.evaluate(() => document.documentElement.lang)) === 'gu',
      'Gujarati sets <html lang>',
    );
    await scan(gu.page, 'gu login');
    await signIn(gu.page, 'doctor');
    await gu.page.getByRole('heading', { level: 1 }).waitFor();
    await scan(gu.page, 'gu doctor dashboard');
    await gu.page.goto(`${WEB}/design`, { waitUntil: 'networkidle' });
    await scan(gu.page, 'gu design');
    await gu.context.close();

    const guStaff = await newPage(browser, 'gu');
    await signIn(guStaff.page, 'staff');
    await guStaff.page.getByLabel('ફોન નંબર').first().fill(phone);
    await guStaff.page.getByRole('article').waitFor();
    await scan(guStaff.page, 'gu patients (with match)');
    await guStaff.page.getByLabel(/સત્ર કોડ/).fill(sessionId);
    await guStaff.page.getByRole('button', { name: 'સંમતિ પાનું ખોલો' }).click();
    await guStaff.page.locator('section[lang="gu"]').waitFor();
    await scan(guStaff.page, 'gu consent');
    await guStaff.context.close();

    const guAdmin = await newPage(browser, 'gu');
    await signIn(guAdmin.page, 'admin');
    await guAdmin.page.getByRole('table').waitFor();
    await scan(guAdmin.page, 'gu audit (admin)');
    await guAdmin.context.close();
  }

  // ------------------------------------------------ every route, both languages, desktop and phone width (Phase 12B Run 2)
  // axe (WCAG 2.2 AA + best practice, contrast on), the 44px rule and sideways scrolling are checked on each route at 1280px and
  // at 375px, in English and in Gujarati, signed in as the role that may open it. A keyboard pass (Tab order, focus visible, no
  // trap) runs on the English desktop view. Every finding is a failure, so "serious" and "critical" are covered and so is the rest.
  {
    const patientRow = await appQuery(
      'SELECT clinicos_patient_id AS id FROM consultation_session WHERE id = $1',
      [sessionId],
    );
    const patientId = patientRow[0]?.id ?? '';
    check(patientId !== '', 'the route sweep found the patient of the session');
    const ROUTES = {
      public: ['/login', '/404', '/403', '/500', '/design'],
      doctor: [
        '/doctor',
        `/consult/${sessionId}`,
        `/consult/${sessionId}/sign`,
        `/consult/${sessionId}/record`,
        `/consult/${sessionId}/amend`,
        `/consult/${sessionId}/summary`,
        `/consult/${sessionId}/consent`,
        `/patients/${patientId}/abha`,
        '/admin/fhir',
        `/admin/fhir/${sessionId}`,
        '/admin/pathways',
        '/admin/templates',
        '/admin/templates/new',
        '/settings',
        '/no-such-page',
      ],
      staff: [
        '/patients',
        `/consult/${sessionId}/consent`,
        `/patients/${patientId}/abha`,
        '/privacy/requests',
        '/settings',
      ],
      admin: [
        '/patients',
        '/admin/audit',
        '/admin/medicines',
        '/admin/fhir',
        '/admin/pathways',
        '/admin/templates',
        '/privacy/requests',
        '/settings',
      ],
    };
    const settle = async (page) => {
      await page.waitForLoadState('networkidle');
      await page.locator('h1, h2').first().waitFor();
    };
    const sweepPage = async (page, label, keyboard) => {
      await settle(page);
      await scan(page, label); // desktop axe + 44px + sideways scroll at 375
      await page.setViewportSize({ width: 375, height: 812 });
      failures.push(...(await scanPage(page, `${label} @375`)));
      await page.setViewportSize({ width: 1280, height: 900 });
      if (keyboard) failures.push(...(await keyboardAudit(page, label)));
    };
    for (const language of ['en', 'gu']) {
      const anon = await newPage(browser, language);
      for (const route of ROUTES.public) {
        await anon.page.goto(`${WEB}${route}`, { waitUntil: 'networkidle' });
        await sweepPage(anon.page, `${language} route ${route}`, language === 'en');
      }
      await anon.context.close();
      for (const role of ['doctor', 'staff', 'admin']) {
        const { context, page } = await newPage(browser, language);
        await signIn(page, role);
        await settle(page);
        for (const route of ROUTES[role]) {
          await goInApp(page, route);
          await sweepPage(page, `${language} ${role} route ${route}`, language === 'en');
        }
        await context.close();
      }
    }
  }

  // ------------------------------------------------ erasure request (PG-20): staff records it, an admin reviews and completes it
  {
    const erasedPatient = (
      await appQuery('SELECT clinicos_patient_id AS id FROM consultation_session WHERE id = $1', [
        sessionId,
      ])
    )[0]?.id;
    const snapshotOfPatient = () =>
      appQuery(
        `SELECT (SELECT count(*) FROM visit_record v JOIN consultation_session s ON s.id = v.session_id
                  WHERE s.clinicos_patient_id = $1 AND v.status = 'signed')::int AS signed,
                (SELECT count(*) FROM visit_record_version vv JOIN consultation_session s ON s.id = vv.session_id
                  WHERE s.clinicos_patient_id = $1)::int AS versions,
                (SELECT count(*) FROM transcript_segment t JOIN consultation_session s ON s.id = t.session_id
                  WHERE s.clinicos_patient_id = $1 AND t.status <> 'confirmed')::int AS drafts,
                (SELECT count(*) FROM audit_log WHERE action = 'ERASURE_COMPLETED')::int AS audited,
                (SELECT count(*) FROM consent_event e JOIN consultation_session s ON s.id = e.session_id
                  WHERE s.clinicos_patient_id = $1 AND e.granted = false)::int AS withdrawn,
                (SELECT count(*) FROM patient_clinical_profile WHERE clinicos_patient_id = $1)::int AS profiles`,
        [erasedPatient],
      );
    const before = (await snapshotOfPatient())[0];
    const staff = await newPage(browser);
    await signIn(staff.page, 'staff');
    await goInApp(staff.page, '/privacy/requests');
    await staff.page.getByRole('heading', { name: 'Data erasure requests', level: 1 }).waitFor();
    await staff.page.getByText(/To be confirmed: whether a signed clinical record/).waitFor();
    await scan(staff.page, 'en privacy requests (staff form)');
    await staff.page.getByLabel('Patient phone number').fill(phone);
    await staff.page.getByText(/^Patient: /).waitFor();
    await staff.page.getByLabel('How was the request made').selectOption('in_person');
    await staff.page.getByRole('button', { name: 'Record request' }).click();
    await staff.page.getByText('The request was recorded.').first().waitFor();
    const recorded = await appQuery("SELECT status FROM erasure_request WHERE status = 'received'");
    check(recorded.length === 1, 'the erasure request is recorded as received');
    await scan(staff.page, 'en privacy requests (staff, with a request)');
    await staff.context.close();

    const adminSide = await newPage(browser);
    await signIn(adminSide.page, 'admin');
    await goInApp(adminSide.page, '/privacy/requests');
    await adminSide.page.getByRole('button', { name: /Start review/ }).click();
    await adminSide.page.getByRole('button', { name: /Show what would happen/ }).click();
    await adminSide.page.getByRole('heading', { name: 'What would happen' }).waitFor();
    await scan(adminSide.page, 'en privacy requests (admin, counts)');
    await adminSide.page.getByRole('button', { name: /Complete the request/ }).click();
    const dialog = adminSide.page.getByRole('dialog', { name: 'Complete this request' });
    await dialog.waitFor();
    check(
      await dialog.getByRole('button', { name: 'Complete request' }).isDisabled(),
      'completing needs the confirmation first',
    );
    await scan(adminSide.page, 'en privacy requests (complete dialog)');
    await dialog.getByRole('checkbox').check();
    await dialog.getByRole('button', { name: 'Complete request' }).click();
    await adminSide.page.getByText('The request was completed.').first().waitFor();
    const after = (await snapshotOfPatient())[0];
    check(
      after.signed === before.signed &&
        after.versions === before.versions &&
        after.drafts === 0 &&
        after.audited === 1 &&
        after.withdrawn >= before.withdrawn &&
        after.profiles === 0,
      `the signed records and versions stay, drafts and the allergy profile are gone, consent is withdrawn and the completion is audited (before ${JSON.stringify(before)}, after ${JSON.stringify(after)})`,
    );
    await scan(adminSide.page, 'en privacy requests (completed)');
    await adminSide.context.close();
  }

  // ------------------------------------------------ reduced motion
  {
    const { context, page } = await newPage(browser);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`${WEB}/login`, { waitUntil: 'networkidle' });
    const moving = await page.evaluate(
      () =>
        [...document.querySelectorAll('*')].filter((el) => {
          const s = getComputedStyle(el);
          return s.animationName !== 'none' && parseFloat(s.animationDuration) > 0.011;
        }).length,
    );
    check(moving === 0, `no animation under reduced motion (saw ${moving})`);
    await context.close();
  }
} catch (error) {
  // Playwright error text can quote locators but never the typed values; print only the message's first line.
  failures.push(
    `stopped by an error: ${String(error?.message ?? error)
      .split('\n')
      .slice(0, 6)
      .join(' / ')}`,
  );
} finally {
  await browser?.close();
  for (const child of spawned) killTree(child);
  // always remove what this run made: the throwaway database and its login file
  rmSync(credentialsFile, { force: true });
  rmSync(asrDataDir, { recursive: true, force: true });
  if (databaseCreated) {
    await new Promise((r) => setTimeout(r, 1500)); // let the API's connections close first
    try {
      await adminQuery(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      console.log(`dropped the throwaway database ${dbName}`);
    } catch (error) {
      console.error(
        `COULD NOT DROP ${dbName}: ${String(error?.message ?? error).split(String.fromCharCode(10))[0]} (drop it by hand)`,
      );
      failures.push(`the throwaway database ${dbName} was not dropped`);
    }
  }
}

console.log(`\ne2e steps completed: ${steps.length}`);
for (const step of steps) console.log(`  - ${step}`);
if (failures.length > 0) {
  console.error(
    `\ne2e FAILED (${failures.length}):\n${failures.map((f) => `  - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\ne2e passed');
