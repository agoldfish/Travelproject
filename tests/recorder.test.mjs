// The Raspberry Pi recorder (recorder/) is Python. This runs its own tests and checks it agrees with the Worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseSiriVm } from '../worker/src/siri.js';
import { checkSpread } from '../worker/src/spread.js';

const dir = new URL('../recorder/', import.meta.url).pathname;
const python = (args, env = {}) => spawnSync('python3', ['-B', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
const skip = python(['-c', 'import tomllib']).status === 0 ? false : 'needs Python 3.11 or newer';

test('the recorder passes its own tests, and the Worker accepts the table it makes', { skip }, () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ht-')), 'spread.json');
  const r = python(['-m', 'unittest', 'test_recorder'], { KEEP_SPREAD: out });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(checkSpread(JSON.parse(fs.readFileSync(out, 'utf8'))), null);
});

test('the recorder reads the bus feed the way the Worker does', { skip }, () => {
  const xml = new URL('./fixtures/siri-vm-sample.xml', import.meta.url).pathname;
  const r = python(['-c', 'import json, sys, recorder; print(json.dumps(recorder.parse_siri(open(sys.argv[1], "rb").read(), {"Y1", "M3X"})[0]))', xml]);
  assert.equal(r.status, 0, r.stderr);
  const same = (v) => [v.line.toUpperCase(), v.lineRef, v.direction || '', v.operator, v.originRef || '', v.destinationRef || '', v.destination || '', v.originAimedDeparture || '', v.lat, v.lon, v.bearing, Date.parse(v.recordedAt) / 1000, v.vehicleRef, v.journeyRef || ''];
  const theirs = JSON.parse(r.stdout).map((b) => [b.line, b.line_ref, b.direction, b.operator, b.origin_ref, b.dest_ref, b.dest, b.start_aimed, b.lat, b.lon, b.bearing, b.t, b.vehicle, b.journey_ref]);
  assert.deepEqual(theirs, parseSiriVm(fs.readFileSync(xml, 'utf8')).map(same));
});
