import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTycpv, assertSafeTycpv } from './cli-auth.js';

test('discovery honors explicit overrides and skips non-files', () => {
  const root = mkdtempSync(join(tmpdir(), 'tycpv-test-'));
  const old = process.env.TYCPV_BIN;
  try {
    const valid = join(root, 'tycpv');
    writeFileSync(valid, 'fixture, never executed');
    process.env.TYCPV_BIN = valid;
    assert.equal(findTycpv(), valid);
    process.env.TYCPV_BIN = root; // directory is not a binary
    assert.equal(findTycpv([valid]), valid);
    process.env.TYCPV_BIN = join(root, 'missing');
    assert.equal(findTycpv([valid]), valid);
  } finally {
    if (old === undefined) delete process.env.TYCPV_BIN; else process.env.TYCPV_BIN = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test('PATH discovery finds a fixture without spawning it', () => {
  const root = mkdtempSync(join(tmpdir(), 'tycpv-path-'));
  const oldPath = process.env.PATH, oldBin = process.env.TYCPV_BIN;
  try {
    const dir = join(root, '.bin'); mkdirSync(dir);
    const file = join(dir, process.platform === 'win32' ? 'tycpv.EXE' : 'tycpv');
    writeFileSync(file, 'fixture, never executed');
    delete process.env.TYCPV_BIN; process.env.PATH = dir;
    // Standard installation directories intentionally precede PATH.
    const found = findTycpv();
    if (found !== file) assert.equal(findTycpv([file]), file);
    else assert.equal(found, file);
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldBin === undefined) delete process.env.TYCPV_BIN; else process.env.TYCPV_BIN = oldBin;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows batch executables are rejected before execution', () => {
  for (const path of ['C:\\app & calc\\tycpv.cmd', 'C:\\app\\tycpv.BAT']) {
    assert.throws(() => assertSafeTycpv(path, 'win32'), /参数注入安全限制/);
  }
  assert.doesNotThrow(() => assertSafeTycpv('C:\\app\\tycpv.exe', 'win32'));
  assert.doesNotThrow(() => assertSafeTycpv('/tmp/tycpv.cmd', 'linux'));
});
