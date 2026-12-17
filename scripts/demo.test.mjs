import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { buildDemoEnv, resolveDemoFixtures } from './demo.mjs';
import { ROOT } from './lib.mjs';

test('resolveDemoFixtures points to existing _toy pathway, slot-map, and concept files', () => {
  const fixtures = resolveDemoFixtures(ROOT);
  assert.ok(existsSync(fixtures.pathwaysDir), 'pathwaysDir exists');
  assert.ok(existsSync(fixtures.slotMapFile), 'slotMapFile exists');
  assert.ok(existsSync(fixtures.conceptsFile), 'conceptsFile exists');
});

test('buildDemoEnv aligns toy pathways, slot-map, concepts, and mock AI flags', () => {
  const env = buildDemoEnv(ROOT, { NODE_ENV: 'development' });
  assert.equal(env.SIMULATED_DATA_ONLY, 'true');
  assert.equal(env.PATHWAYS_ALLOW_TEST, 'true');
  assert.equal(env.ASR_ENABLE_MOCK, 'true');
  assert.equal(env.ASR_DEFAULT_ENGINE, 'mock');
  assert.equal(env.LLM_PROVIDER, 'mock');
  assert.equal(env.LLM_ALLOW_REAL_DATA, 'false');
  assert.equal(env.VITE_DEMO_MODE, 'true');
  assert.ok(env.CONCEPTS_FILE.endsWith('toy-concepts.json'));
  assert.ok(env.PATHWAYS_SLOT_MAP.endsWith('slot-map.json'));
});

test('buildDemoEnv refuses production mode', () => {
  assert.throws(
    () => buildDemoEnv(ROOT, { NODE_ENV: 'production' }),
    /refused when NODE_ENV=production/i,
  );
});
