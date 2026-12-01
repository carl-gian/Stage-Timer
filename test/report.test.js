'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { StageService } = require('../src/core/service');
const { StageTimer } = require('../src/core/timer');
const { createServer } = require('../src/core/server');
const { buildSchedule } = require('../src/core/schedule');
const { startFakeObs } = require('./fake-obs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await sleep(10);
  }
}
const feed = async () => ({ ok: true, text: async () => JSON.stringify([{ Date: '2026-10-26T00:00:00', Talks: [] }]) });

/** A midweek service with a controllable clock: run(key, seconds) times a whole part and stops it. */
async function midweek() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
  let tick = 0; // distinct report ids even though the wall clock is fixed
  const service = new StageService({ dataDir: dir, now: () => new Date(2026, 9, 28, 19, 30, tick++), fetchImpl: feed });
  await service.loadSchedule();
  let t = 0;
  service.timer.now = () => t;
  const run = (key, seconds, { adjust = 0 } = {}) => {
    service.timer.select(service.timer.items.find((i) => i.key === key).id);
    if (adjust) service.timer.adjust(adjust);
    service.timer.start();
    t += seconds * 1000;
    service.timer.finish();
  };
  return { dir, service, run };
}

test('timer: stopping a part announces it and remembers the target it was timed against', () => {
  let t = 0;
  const timer = new StageTimer({ now: () => t });
  timer.setSchedule(buildSchedule({ type: 'weekend' }));
  const finished = [];
  timer.on('part-finish', (p) => finished.push([p.key, p.completedSecs, p.completedTargetSecs]));
  timer.finish(); // nothing started: nothing to announce
  timer.start();
  timer.adjust(60);
  t += 1900000;
  timer.finish();
  assert.deepStrictEqual(finished, [['public', 1900, 1860]]);
});

test('report: over and under are measured against the target the clock counted to', async () => {
  const { service, run } = await midweek();
  run('opening', 70); // 1:00 planned -> 10 s over
  run('treasures', 580, { adjust: 30 }); // 10:00 planned, extended to 10:30 -> 50 s under
  run('digging', 600); // exactly on time
  const r = service.makeReport();

  const by = Object.fromEntries(r.parts.map((p) => [p.key, p]));
  assert.deepStrictEqual([by.opening.plannedSecs, by.opening.actualSecs, by.opening.diffSecs], [60, 70, 10]);
  assert.deepStrictEqual([by.treasures.plannedSecs, by.treasures.targetSecs, by.treasures.actualSecs, by.treasures.diffSecs], [600, 630, 580, -50]);
  assert.strictEqual(by.digging.diffSecs, 0);
  assert.strictEqual(by.reading.actualSecs, null); // not timed yet
  assert.strictEqual(by.reading.diffSecs, null);
  assert.deepStrictEqual(
    { timed: r.totals.timedParts, over: r.totals.overParts, under: r.totals.underParts, onTime: r.totals.onTimeParts, net: r.totals.diffSecs, actual: r.totals.actualSecs },
    { timed: 3, over: 1, under: 1, onTime: 1, net: -40, actual: 1250 },
  );
  assert.strictEqual(r.trigger, null);
});

test('report: made when the Bible Study is stopped, not for Concluding Comments, and remembered', async () => {
  const { dir, service, run } = await midweek();
  run('opening', 60);
  run('living1', 900);
  assert.strictEqual(service.reports.list().length, 0);
  assert.strictEqual(service.snapshot().report, null);

  let announced = 0;
  service.on('report', () => announced++);
  run('study', 1850); // 50 s over
  assert.strictEqual(announced, 1);
  const [only] = service.reports.list();
  const saved = service.reports.get(only.id);
  assert.strictEqual(saved.trigger, 'Congregation Bible Study');
  assert.strictEqual(saved.parts.find((p) => p.key === 'study').diffSecs, 50);
  assert.strictEqual(saved.totals.timedParts, 3);
  assert.strictEqual(service.snapshot().report.id, only.id);

  run('concluding', 180);
  assert.strictEqual(service.reports.list().length, 1);

  const reopened = new StageService({ dataDir: dir, fetchImpl: feed });
  assert.strictEqual(reopened.snapshot().report.id, only.id);
});

test('report: the Watchtower Study makes one on the weekend', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
  const service = new StageService({ dataDir: dir, now: () => new Date(2026, 9, 31, 10, 0, 0), fetchImpl: feed });
  await service.loadSchedule();
  let t = 0;
  service.timer.now = () => t;
  service.timer.start();
  t += 1800000;
  service.timer.finish(); // Public Talk
  assert.strictEqual(service.reports.list().length, 0);
  service.timer.start();
  t += 3500000;
  service.timer.finish(); // Watchtower Study, 100 s under
  const [r] = service.reports.list();
  assert.strictEqual(r.meetingType, 'weekend');
  assert.strictEqual(service.reports.get(r.id).trigger, 'Watchtower Study');
  assert.strictEqual(r.diffSecs, -100);
});

test('report: web page and API', async () => {
  const { service, run } = await midweek();
  run('study', 1800);
  const server = createServer(service, { mdns: false });
  const port = await server.start(45813);
  const base = `http://127.0.0.1:${port}`;

  const latest = await (await fetch(`${base}/api/report`)).json();
  assert.strictEqual(latest.trigger, 'Congregation Bible Study');
  assert.strictEqual((await fetch(`${base}/api/report?id=${latest.id}`)).status, 200);
  assert.strictEqual((await fetch(`${base}/api/report?id=..%2Fsettings`)).status, 404); // no wandering outside the reports folder
  assert.strictEqual((await fetch(`${base}/api/report?id=nope`)).status, 404);
  assert.strictEqual((await (await fetch(`${base}/api/reports`)).json()).length, 1);
  assert.strictEqual((await fetch(`${base}/report`)).status, 200);
  assert.strictEqual((await (await fetch(`${base}/api/state`)).json()).report.id, latest.id);

  const made = await fetch(`${base}/api/timer/report`, { method: 'POST' }); // host computer: no PIN needed
  assert.strictEqual(made.status, 200);
  assert.strictEqual((await (await fetch(`${base}/api/reports`)).json()).length, 2);
  await server.close();
});

test('default scene: stopping a part shows it, unless it is already on air or none is set', async () => {
  const fake = await startFakeObs({ bridge: true, transitionMs: 50, program: 'A' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
  const service = new StageService({ dataDir: dir, now: () => new Date(2026, 9, 31, 10, 0, 0), fetchImpl: feed }); // weekend
  await service.loadSchedule();
  const triggers = () => fake.requests.filter((r) => r.type === 'TriggerStudioModeTransition').length;

  await service.updateSettings({ obsEnabled: true, obsUrl: fake.url, obsSettleMs: 100 });
  await until(() => service.obs.connected);
  service.timer.start();
  service.timer.finish(); // no default scene yet
  await sleep(300);
  assert.strictEqual(fake.requests.filter((r) => r.type === 'SetCurrentPreviewScene').length, 0);

  await service.updateSettings({ obsDefaultScene: 123 }); // not a scene name: ignored
  assert.strictEqual(service.settings.obsDefaultScene, '');
  await service.updateSettings({ obsDefaultScene: 'C' });
  service.timer.start();
  service.timer.finish(); // stopping the Watchtower Study: default scene, and a report too
  await until(() => triggers() === 1 && fake.state.program === 'C');
  assert.strictEqual(service.reports.list().length, 1);

  service.timer.start();
  service.timer.finish(); // C is already on air
  await sleep(300);
  assert.strictEqual(triggers(), 1);

  await service.updateSettings({ obsEnabled: false });
  await fake.close();
});

test('pdf: file names, never overwriting, and the saved path is remembered', async () => {
  const { pdfName } = require('../src/core/report');
  const { uniquePath } = require('../src/pdf');
  assert.strictEqual(pdfName({ meetingType: 'midweek', createdAt: new Date(2026, 9, 27, 20, 5).toISOString() }), 'MIDWEEK Time Report 10-27-2026.pdf');
  assert.strictEqual(pdfName({ meetingType: 'weekend', createdAt: new Date(2026, 0, 4, 11, 0).toISOString() }), 'WEEKEND Time Report 01-04-2026.pdf');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
  const first = uniquePath(dir, 'MIDWEEK Time Report 10-27-2026.pdf');
  assert.strictEqual(path.basename(first), 'MIDWEEK Time Report 10-27-2026.pdf');
  fs.writeFileSync(first, 'x');
  assert.strictEqual(path.basename(uniquePath(dir, 'MIDWEEK Time Report 10-27-2026.pdf')), 'MIDWEEK Time Report 10-27-2026 (2).pdf');

  const { service, run } = await midweek();
  let announced;
  service.on('report', (r) => (announced = r));
  run('study', 1800);
  assert.strictEqual(announced.id, service.latestReport.id); // the event carries the report, for the PDF writer
  service.attachPdf(announced.id, ['/desktop/copy.pdf', first]); // Desktop copy, then the Documents copy the app opens
  assert.strictEqual(service.reports.list()[0].pdfPath, first);
  assert.deepStrictEqual(service.reports.get(announced.id).pdfPaths, ['/desktop/copy.pdf', first]);
  assert.strictEqual(service.reports.get(announced.id).totals.timedParts, 1); // rest of the report untouched
});

test('counseling scene: after a ministry student talk only; other parts use the default', async () => {
  const fake = await startFakeObs({ bridge: true, transitionMs: 50, program: 'A' });
  const withTalks = async () => ({ ok: true, text: async () => JSON.stringify([{ Date: '2026-10-26T00:00:00', Talks: [{ TalkType: 100, Minutes: 4, IsStudentTalk: false }, { TalkType: 101, Minutes: 3, IsStudentTalk: true }] }]) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
  const service = new StageService({ dataDir: dir, now: () => new Date(2026, 9, 28, 19, 30, 0), fetchImpl: withTalks });
  await service.loadSchedule();
  await service.updateSettings({ obsEnabled: true, obsUrl: fake.url, obsSettleMs: 50, obsDefaultScene: 'C', obsCounselScene: 'B' });
  await until(() => service.obs.connected);
  const stop = (key) => {
    service.timer.select(service.timer.items.find((i) => i.key === key).id);
    service.timer.start();
    service.timer.finish();
  };

  stop('ministry2'); // a student talk: counsel is given
  await until(() => fake.state.program === 'B' && !service.switcher.busy);
  stop('ministry1'); // not a student talk
  await until(() => fake.state.program === 'C' && !service.switcher.busy);
  stop('digging'); // Treasures: default again, already on air
  await sleep(200);
  assert.strictEqual(fake.requests.filter((r) => r.type === 'TriggerStudioModeTransition').length, 2);

  await service.updateSettings({ obsCounselScene: '' }); // no counseling scene: falls back to the default
  stop('ministry2');
  await sleep(200);
  assert.strictEqual(fake.state.program, 'C');
  await service.updateSettings({ obsEnabled: false });
  await fake.close();
});

test('on-the-fly scenes: set mid-part from the control page, counseling scene per part', async () => {
  const fake = await startFakeObs({ bridge: true, transitionMs: 50, program: 'A' });
  const withTalks = async () => ({ ok: true, text: async () => JSON.stringify([{ Date: '2026-10-26T00:00:00', Talks: [{ TalkType: 101, Minutes: 3, IsStudentTalk: true }] }]) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
  const service = new StageService({ dataDir: dir, now: () => new Date(2026, 9, 28, 19, 30, 0), fetchImpl: withTalks });
  await service.loadSchedule();
  await service.updateSettings({ obsEnabled: true, obsUrl: fake.url, obsSettleMs: 50, obsCounselScene: 'A' });
  await until(() => service.obs.connected && service.switcher.scenes.length);
  const server = createServer(service, { mdns: false });
  const port = await server.start(45814);
  const base = `http://127.0.0.1:${port}`;
  const post = (body) => fetch(`${base}/api/timer/scene`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  service.timer.select(service.timer.items.find((i) => i.key === 'ministry2').id);
  // not started yet: remembered, nothing sent to OBS
  assert.strictEqual((await post({ key: 'ministry2', scene: 'B', kind: 'scene' })).status, 200);
  await sleep(150);
  assert.strictEqual(fake.requests.filter((r) => r.type === 'SetCurrentPreviewScene').length, 0);
  let snap = await (await fetch(`${base}/api/state`)).json();
  assert.deepStrictEqual([snap.obs.assigned.ministry2, snap.obs.scenes], ['B', ['A', 'B', 'C']]);

  service.timer.start(); // part starts: its scene goes on air
  await until(() => fake.state.program === 'B' && !service.switcher.busy);

  await post({ key: 'ministry2', scene: 'C', kind: 'scene' }); // changed mid-part: on air right away
  await until(() => fake.state.program === 'C' && !service.switcher.busy);
  await post({ key: 'ministry2', scene: 'A', kind: 'counsel' }); // counseling scene only remembered
  await sleep(150);
  assert.strictEqual(fake.state.program, 'C');
  snap = await (await fetch(`${base}/api/state`)).json();
  assert.strictEqual(snap.obs.counsel.ministry2, 'A');

  await post({ key: 'ministry2', scene: 'B', kind: 'counsel' });
  service.timer.finish(); // the part's own counseling scene beats the general one
  await until(() => fake.state.program === 'B' && !service.switcher.busy);

  await post({ key: 'ministry2', scene: '', kind: 'counsel' }); // cleared: back to the general one
  assert.strictEqual(service.snapshot().obs.counsel.ministry2, undefined);
  // none of this was saved: Settings keep what they had
  assert.deepStrictEqual([service.settings.obsScenes.midweek, service.settings.obsCounselScenes.midweek], [undefined, undefined]);
  await server.close();
  await service.updateSettings({ obsEnabled: false });
  await fake.close();
});

test('scenes picked on the control page are for this meeting only; Settings are used again next meeting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
  let day = new Date(2026, 9, 28, 19, 30, 0); // a Wednesday
  const service = new StageService({ dataDir: dir, now: () => day, fetchImpl: async () => { throw new Error('offline'); } });
  await service.loadSchedule();
  service.assignScene({ meetingType: 'midweek', key: 'reading', scene: 'Saved' }); // in Settings
  service.assignScene({ meetingType: 'midweek', key: 'gems', scene: 'Gems' });

  service.setPartScene({ key: 'reading', scene: 'Tonight' }); // changed on the control page during the meeting
  service.setPartScene({ key: 'gems', scene: '' }); // "None" for tonight
  assert.deepStrictEqual([service.snapshot().obs.assigned.reading, service.snapshot().obs.assigned.gems], ['Tonight', undefined]);
  assert.deepStrictEqual(service.settings.obsScenes.midweek, { reading: 'Saved', gems: 'Gems' });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).obsScenes.midweek, { reading: 'Saved', gems: 'Gems' });

  await service.loadSchedule(); // the same meeting reloaded (e.g. Refresh): still tonight's choice
  assert.strictEqual(service.snapshot().obs.assigned.reading, 'Tonight');

  day = new Date(2026, 10, 4, 19, 30, 0); // next week's midweek meeting
  await service.refreshForToday();
  assert.deepStrictEqual(service.snapshot().obs.assigned, { reading: 'Saved', gems: 'Gems' });
});
