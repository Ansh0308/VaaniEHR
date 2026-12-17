// Dedicated local demonstration launcher (Phase 6C).
// Starts api-node, asr-py, and web with a single consistent set of synthetic _toy fixtures and mock AI adapters,
// passed ONLY via child-process environment variables so .env files and production defaults are never modified.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { apiEnv, asrEnv, infraEnv, requireEnvFiles } from './docker-lib.mjs';
import { ROOT } from './lib.mjs';

export function resolveDemoFixtures(root = ROOT) {
  return {
    pathwaysDir: join(root, 'packages', 'rules', 'fixtures', 'pathways'),
    slotMapFile: join(root, 'packages', 'rules', 'fixtures', 'pathways', '_toy', 'slot-map.json'),
    conceptsFile: join(root, 'packages', 'rules', 'fixtures', 'concepts', 'toy-concepts.json'),
  };
}

export function verifyDemoFixtures(root = ROOT) {
  const fixtures = resolveDemoFixtures(root);
  const missing = Object.values(fixtures).filter((p) => !existsSync(p));
  if (missing.length > 0) {
    throw new Error(`Missing demo fixture(s):\n  - ${missing.join('\n  - ')}`);
  }
  return fixtures;
}

export function buildDemoEnv(root = ROOT, baseEnv = process.env) {
  if (baseEnv.NODE_ENV === 'production') {
    throw new Error('Demo mode is refused when NODE_ENV=production');
  }
  const fixtures = verifyDemoFixtures(root);
  return {
    ...baseEnv,
    NODE_ENV: baseEnv.NODE_ENV || 'development',
    SIMULATED_DATA_ONLY: 'true',
    PATHWAYS_DIR: fixtures.pathwaysDir,
    PATHWAYS_ALLOW_TEST: 'true',
    PATHWAYS_SLOT_MAP: fixtures.slotMapFile,
    CONCEPTS_FILE: fixtures.conceptsFile,
    ASR_ENABLE_MOCK: 'true',
    ASR_DEFAULT_ENGINE: 'mock',
    LLM_PROVIDER: 'mock',
    LLM_ALLOW_REAL_DATA: 'false',
    VITE_DEMO_MODE: 'true',
  };
}

function prefixStream(stream, tag, out) {
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) {
      out.write(`[${tag}] ${line}\n`);
    }
  });
  stream.on('end', () => {
    if (buf) out.write(`[${tag}] ${buf}\n`);
  });
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const demoEnv = buildDemoEnv(ROOT, process.env);

  if (dryRun) {
    const fixtures = resolveDemoFixtures(ROOT);
    console.log('VaaniEHR demo configuration verified (dry run):');
    console.log(`  PATHWAYS_DIR=${fixtures.pathwaysDir}`);
    console.log(`  PATHWAYS_SLOT_MAP=${fixtures.slotMapFile}`);
    console.log(`  CONCEPTS_FILE=${fixtures.conceptsFile}`);
    console.log('  PATHWAYS_ALLOW_TEST=true');
    console.log('  ASR_ENABLE_MOCK=true (engine=mock)');
    console.log('  LLM_PROVIDER=mock (LLM_ALLOW_REAL_DATA=false)');
    console.log('  VITE_DEMO_MODE=true');
    process.exit(0);
  }

  requireEnvFiles([infraEnv, apiEnv, asrEnv]);

  console.log('Starting VaaniEHR in isolated synthetic DEMO mode...');
  console.log('  Web UI:      http://localhost:5173');
  console.log('  API:         http://localhost:4000');
  console.log('  Speech/AI:   http://localhost:8000 (mock ASR & mock extraction)');
  console.log('  Pathways:    _toy synthetic fixtures + matching toy-concepts.json');
  console.log('  Credentials: see git-ignored data/dev-credentials.json (never printed)');

  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const nodeBin = process.execPath;
  const specs = [
    { tag: 'api', cmd: npmBin, args: ['run', 'dev', '-w', 'apps/api-node'] },
    { tag: 'asr', cmd: nodeBin, args: ['scripts/py.mjs', 'dev'] },
    { tag: 'web', cmd: npmBin, args: ['run', 'dev', '-w', 'apps/web'] },
  ];

  const children = specs.map((spec) => {
    const child = spawn(spec.cmd, spec.args, {
      cwd: ROOT,
      env: demoEnv,
      shell: process.platform === 'win32' && spec.cmd.endsWith('.cmd'),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    prefixStream(child.stdout, spec.tag, process.stdout);
    prefixStream(child.stderr, spec.tag, process.stderr);
    child.on('exit', (code) => {
      if (code !== null && code !== 0) {
        console.error(`[${spec.tag}] exited with code ${code}`);
      }
    });
    return child;
  });

  const shutdown = (signal) => {
    for (const child of children) {
      if (!child.killed) child.kill(signal);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
