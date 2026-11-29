'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { buildSchedule } = require('../src/core/schedule');
const { StageTimer } = require('../src/core/timer');
const { AdaptivePlanner, nearest15Before } = require('../src/core/adaptive');

const at = (h, m, s = 0) => new Date(2026, 9, 28, h, m, s).getTime();
const midweek = () => buildSchedule({ type: 'midweek', meeting: null });
const byKey = (items, k) => items.find((i) => i.key === k);

// Meeting starts 18:00 -> living part 1 is due at 18:51:40, meeting ends 19:40.
function evalAt(mode, nowMs, key = 'living1') {
  const items = midweek();
  const p = new AdaptivePlanner({ mode, type: 'midweek' });
  p.noteStart(byKey(items, 'opening'), at(18, 5));
  return p.evaluate(items, byKey(items, key), nowMs);
}

test('start time snaps back to the nearest quarter hour', () => {
  assert.strictEqual(nearest15Before(at(18, 5)), at(18, 0));
  assert.strictEqual(nearest15Before(at(18, 20)), at(18, 15));
  assert.strictEqual(nearest15Before(at(18, 35)), at(18, 30));
  assert.strictEqual(nearest15Before(at(18, 50)), at(18, 45));
});

test('running 4 min late shortens a living part in proportion', () => {
  // adaptive parts from living1: 900 + 1800 + 180 = 2880 s -> living1 takes 900/2880 of the 240 s
  assert.strictEqual(evalAt('oneWay', at(18, 55, 40)).adaptedSecs, 825);
  assert.strictEqual(evalAt('twoWay', at(18, 55, 40)).adaptedSecs, 825);
});

test('running early only lengthens in two-way mode', () => {
  assert.strictEqual(evalAt('oneWay', at(18, 47, 40)).adaptedSecs, null);
  assert.strictEqual(evalAt('twoWay', at(18, 47, 40)).adaptedSecs, 975);
});

test('no change when off, on time, wildly out, or part is not adaptive', () => {
  assert.strictEqual(evalAt('none', at(18, 55, 40)).adaptedSecs, null);
  assert.strictEqual(evalAt('twoWay', at(18, 51, 50)).adaptedSecs, null); // 10 s off
  assert.strictEqual(evalAt('twoWay', at(19, 20)).adaptedSecs, null); // > 15 min out
  assert.strictEqual(evalAt('twoWay', at(18, 40), 'reading').adaptedSecs, null);
});

test('overrun is reported between 2 and 20 minutes, allowing for the interval song', () => {
  assert.strictEqual(evalAt('oneWay', at(18, 55, 40)).overrunSecs, -450);
  assert.strictEqual(evalAt('oneWay', at(18, 48, 10)).overrunSecs, null); // on time as the interval song begins
  assert.strictEqual(evalAt('none', at(18, 55, 40)).overrunSecs, null);
});

test('without a meeting start time nothing is adapted', () => {
  const items = midweek();
  const p = new AdaptivePlanner({ mode: 'twoWay', type: 'midweek' });
  p.noteStart(byKey(items, 'living1'), at(18, 55, 40)); // not a "starter" part
  assert.strictEqual(p.evaluate(items, byKey(items, 'living1'), at(18, 55, 40)).adaptedSecs, null);
});

test('timer: start of opening pins the meeting, later part adapts on select', () => {
  let now = at(18, 5);
  const timer = new StageTimer({ now: () => now, adaptiveMode: 'oneWay' });
  timer.setSchedule(midweek(), { meetingType: 'midweek' });
  timer.start();
  now += 60000;
  timer.finish(); // Stop: the opening is done (a part that is still being timed is only previewed by select)

  now = at(18, 55, 40);
  const id = byKey(timer.items, 'living1').id;
  timer.select(id);
  assert.strictEqual(timer.snapshot().targetSecs, 825);
  assert.strictEqual(timer.snapshot().overrunSecs, -450);

  // planned time changes recalc from the planned value (no compounding)
  timer.adjust(60);
  assert.strictEqual(byKey(timer.items, 'living1').durationSecs, 960);
  const t1 = timer.snapshot().targetSecs;
  assert.strictEqual(t1, 825 + 60); // the minute added is given in full, on top of the adapted time
  timer.adjust(0);
  assert.strictEqual(timer.snapshot().targetSecs, t1);

  // once running, the target is frozen apart from manual adjustments
  timer.start();
  const running = timer.snapshot().targetSecs;
  now += 600000;
  timer.adjust(30);
  assert.strictEqual(timer.snapshot().targetSecs, running + 30);
});

// Lines up living part 1 at `when`, after the opening pinned the meeting to 18:00.
function livingAt(mode, when) {
  let now = at(18, 5);
  const timer = new StageTimer({ now: () => now, adaptiveMode: mode });
  timer.setSchedule(midweek(), { meetingType: 'midweek' });
  timer.start();
  now += 60000;
  timer.finish();
  now = when;
  timer.select(byKey(timer.items, 'living1').id);
  return { timer, wait: (ms) => (now += ms) };
}

test('+/- before a part starts is given in full with adaptive timing on', () => {
  const cases = [
    ['oneWay', at(18, 51, 40), 900], // on time
    ['twoWay', at(18, 51, 40), 900],
    ['oneWay', at(18, 55, 40), 825], // 4 min late
    ['twoWay', at(18, 47, 40), 975], // 4 min early
  ];
  for (const [mode, when, adapted] of cases) {
    for (const d of [30, 60, -30, -60]) {
      const { timer } = livingAt(mode, when);
      assert.strictEqual(timer.snapshot().targetSecs, adapted);
      timer.adjust(d);
      assert.strictEqual(timer.snapshot().targetSecs, adapted + d, `${mode} ${d}`);
      timer.start(); // starting straight away keeps it
      assert.strictEqual(timer.snapshot().targetSecs, adapted + d, `${mode} ${d} after start`);
    }
  }
});

test('+/- adds up and can be undone before the start', () => {
  const { timer } = livingAt('twoWay', at(18, 55, 40));
  timer.adjust(30);
  timer.adjust(30);
  assert.strictEqual(timer.snapshot().targetSecs, 825 + 60);
  timer.adjust(-60);
  assert.strictEqual(timer.snapshot().targetSecs, 825);
});

test('+/- on the Watchtower Study (the only adaptive part left) is not taken back', () => {
  let now = new Date(2026, 10, 1, 10, 3).getTime();
  const timer = new StageTimer({ now: () => now, adaptiveMode: 'twoWay' });
  timer.setSchedule(buildSchedule({ type: 'weekend', meeting: null }), { meetingType: 'weekend' });
  timer.planner.type = 'weekend';
  timer.start();
  now += 33 * 60000; // public talk runs 3 min long
  timer.finish();
  const before = timer.snapshot().targetSecs;
  timer.adjust(60);
  assert.strictEqual(timer.snapshot().targetSecs, before + 60);
  timer.start();
  assert.strictEqual(timer.snapshot().targetSecs, before + 60);
});

test('+/- while a part runs or is paused moves the target, adaptive on or off', () => {
  for (const mode of ['none', 'oneWay', 'twoWay']) {
    const { timer, wait } = livingAt(mode, at(18, 55, 40));
    timer.start();
    const t0 = timer.snapshot().targetSecs;
    wait(120000);
    timer.adjust(60);
    timer.adjust(-30);
    assert.strictEqual(timer.snapshot().targetSecs, t0 + 30, mode);
    timer.pause();
    timer.adjust(30);
    assert.strictEqual(timer.snapshot().targetSecs, t0 + 60, mode);
    timer.start();
    assert.strictEqual(timer.snapshot().targetSecs, t0 + 60, mode);
  }
});
