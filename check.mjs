// Checks without starting the app: ① main.js matches src ② every string has zh and en, English has no Chinese,
// placeholders match ③ manifests agree ④ the Space names a view that exists ⑤ the tests (tests/*.test.mjs).
// Run: npm run check
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { options } from './build.mjs';
import { STR } from './src/ui/text.mjs';

let bad = 0;
const ok = (label, fn) => { try { fn(); console.log(`✓ ${label}`); } catch (e) { bad++; console.log(`✗ ${label}\n    ${String(e.message).split('\n').slice(0, 6).join('\n    ')}`); } };

const out = await build({ ...options, write: false, logLevel: 'silent' });
ok('main.js 与 src 同步（改了 src 要 npm run build）', () => assert.equal(readFileSync('main.js', 'utf8'), out.outputFiles[0].text));
ok('文案成对：中英都有，英文里没有汉字，占位符一致', () => {
  for (const [k, v] of Object.entries(STR)) {
    assert.ok(Array.isArray(v) && v.length === 2 && v[0] && v[1], `${k}: needs [zh, en]`);
    assert.ok(!/[一-鿿]/.test(v[1]), `${k}: English has Chinese`);
    const ph = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join();
    assert.equal(ph(v[0]), ph(v[1]), `${k}: placeholders differ`);
  }
});
ok('源码里用到的文案键都在字典里', () => {
  const src = readFileSync('src/ui/main.mjs', 'utf8');
  const used = new Set([...src.matchAll(/\bt\('([\w.-]+)'/g), ...src.matchAll(/\bboth\('([\w.-]+)'\)/g)].map((m) => m[1]));
  for (const k of used) assert.ok(STR[k], `missing string: ${k}`);
});
const man = JSON.parse(readFileSync('manifest.json', 'utf8'));
const eng = JSON.parse(readFileSync('tangu-plugins/local-backup-engine/tangu-plugin.json', 'utf8'));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
ok('清单：id 合规、版本一致、只给桌面', () => {
  assert.match(man.id, /^[a-z0-9][a-z0-9-]{0,63}$/);
  assert.equal(man.version, pkg.version);
  assert.equal(eng.version, man.version);
  assert.equal(man.isDesktopOnly, true);
  assert.equal(eng.id, 'local-backup-engine');
  assert.ok(readFileSync('main.js', 'utf8').includes(`"${eng.id}"`) || readFileSync('main.js', 'utf8').includes(`'${eng.id}'`), 'main.js talks to the engine id');
});
ok('Space 指向插件自己的视图和列表', () => {
  const sp = JSON.parse(readFileSync('spaces/local-backup/space.json', 'utf8'));
  assert.equal(sp.id, 'local-backup');
  assert.deepEqual(sp.layout.main.map((v) => v.type), [`plugin:${man.id}:main`]);
  assert.equal(sp.layout.left[0].params.mode, `plugin:${man.id}:snapshots`);
});
const tests = spawnSync(process.execPath, ['--test', 'tests/core.test.mjs', 'tests/service.test.mjs', 'tests/ui.test.mjs'], { stdio: 'inherit' });
if (tests.status !== 0) bad++;
if (bad) { console.log(`\n${bad} check(s) failed`); process.exit(1); }
console.log('\nall checks passed');
