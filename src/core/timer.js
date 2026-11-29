'use strict';

const { EventEmitter } = require('events');
const { AdaptivePlanner } = require('./adaptive');

/**
 * Timestamp-based timer: elapsed time is derived from the clock, never from tick counts,
 * so it cannot drift. Clients are sent {elapsedMs, running, serverNow} and extrapolate.
 */
class StageTimer extends EventEmitter {
  constructor({ now = () => Date.now(), closingSecs = 30, adaptiveMode = 'none' } = {}) {
    super();
    this.now = now;
    this.closingSecs = closingSecs;
    this.items = [];
    this.currentId = null;
    this.previewId = null; // a part picked while another is being timed: selected, not started
    this.base = 0; // ms accumulated while stopped
    this.startedAt = null; // ms timestamp while running
    this.meta = {};
    this.planner = new AdaptivePlanner({ mode: adaptiveMode });
    this.overrunSecs = null;
  }

  get running() {
    return this.startedAt !== null;
  }

  get current() {
    return this.items.find((i) => i.id === this.currentId) || null;
  }

  elapsedMs() {
    return this.base + (this.running ? this.now() - this.startedAt : 0);
  }

  /** Duration the clock counts to: the adapted value if there is one, else the planned one. */
  actualSecs(item) {
    return item.adaptedSecs ?? item.durationSecs;
  }

  setSchedule(items, meta = {}) {
    this.items = items.map((i) => ({ completedSecs: null, completedTargetSecs: null, ...i }));
    this.meta = meta;
    this.base = 0;
    this.startedAt = null;
    this.currentId = items.length ? items[0].id : null;
    this.previewId = null;
    this.planner.reset(meta.meetingType);
    this.overrunSecs = null;
    this._refreshAdaptive();
    this._changed();
  }

  /** The meeting's start time changed: recompute the current part's adapted time and tell everyone. */
  refreshPlan() {
    this._refreshAdaptive();
    this._changed();
  }

  setAdaptiveMode(mode) {
    this.planner.mode = mode;
    this._refreshAdaptive();
    this._changed();
  }

  /** Recompute the current part's adapted duration (only before it has started running). */
  _refreshAdaptive({ starting = false, withOverrun = false } = {}) {
    const cur = this.current;
    if (!cur || this.running || this.base > 0) return;
    if (starting) this.planner.noteStart(cur, this.now());
    // The +/- buttons change durationSecs. The adaptive share is worked out from the part's planned length, and the
    // operator's change is added on top afterwards; otherwise the planner sees "the meeting now needs 30 s more" and
    // takes most (or, for the last adaptive part, all) of the added time straight back.
    const manual = cur.originalSecs != null ? cur.durationSecs - cur.originalSecs : 0;
    const planned = manual ? { ...cur, durationSecs: cur.originalSecs } : cur;
    const items = manual ? this.items.map((i) => (i === cur ? planned : i)) : this.items;
    const r = this.planner.evaluate(items, planned, this.now());
    cur.adaptedSecs = r.adaptedSecs == null ? null : Math.max(10, r.adaptedSecs + manual);
    // Like OnlyT, over/under-run is judged when the next part is lined up (the interval song is still to come).
    if (withOverrun) this.overrunSecs = r.overrunSecs;
  }

  /** A part is being timed (running, or paused part-way). */
  get underway() {
    return this.running || this.base > 0;
  }

  /**
   * Picks a part. While another part is being timed this only *selects* it (`previewId`), for example to set its OBS
   * scene ahead of time: the running timer is left alone. Starting the selected part is a separate, confirmed step.
   */
  select(id) {
    if (!this.items.some((i) => i.id === id)) return false;
    if (this.underway) {
      this.previewId = id === this.currentId ? null : id;
      this._changed();
      return true;
    }
    this.previewId = null;
    this.startedAt = null;
    this.base = 0;
    this.currentId = id;
    this._refreshAdaptive({ withOverrun: true });
    this._changed();
    return true;
  }

  start() {
    if (!this.current || this.running) return;
    const beginning = this.base === 0; // resuming after a pause is not the start of the part
    this._refreshAdaptive({ starting: true });
    this.startedAt = this.now();
    this._changed();
    if (beginning) this.emit('part-start', this.current);
  }

  pause() {
    if (!this.running) return;
    this.base = this.elapsedMs();
    this.startedAt = null;
    this._changed();
  }

  /**
   * Moves on from the part that is being timed to the selected one: it is finished first (its time is recorded, like
   * Stop), then the selected part is lined up, and started too when mode is 'start'.
   */
  switchTo(mode, id = this.previewId) {
    if (id == null || !this.items.some((i) => i.id === id)) return false;
    if (this.underway && id === this.currentId) return false;
    if (this.underway) this.finish();
    this.select(id);
    if (mode === 'start') this.start();
    return true;
  }

  /** Stop = this part is done: remember how long it took and line up the next part. */
  finish() {
    const cur = this.current;
    if (!cur || (!this.running && this.base === 0)) return;
    cur.completedSecs = Math.round(this.elapsedMs() / 1000);
    cur.completedTargetSecs = this.actualSecs(cur); // what the clock was counting to, for over/under reporting
    this.startedAt = null;
    this.base = 0;
    const next = this.items[this.items.indexOf(cur) + 1];
    this.previewId = null;
    if (next) this.select(next.id);
    else this._changed();
    this.emit('part-finish', cur);
  }

  reset() {
    this.base = 0;
    this.startedAt = null;
    this.previewId = null;
    this._changed();
  }

  /** Lengthen / shorten the current part. Never goes below 10 seconds. */
  adjust(deltaSecs) {
    const cur = this.current;
    if (!cur) return;
    cur.durationSecs = Math.max(10, cur.durationSecs + Math.round(deltaSecs));
    if (this.running || this.base > 0) {
      // already under way: just move the target by the same amount
      if (cur.adaptedSecs != null) cur.adaptedSecs = Math.max(10, cur.adaptedSecs + Math.round(deltaSecs));
    } else {
      this._refreshAdaptive();
    }
    this._changed();
  }

  setClosingSecs(secs) {
    this.closingSecs = secs;
    this._changed();
  }

  snapshot() {
    const cur = this.current;
    return {
      serverNow: this.now(),
      running: this.running,
      elapsedMs: this.elapsedMs(),
      closingSecs: this.closingSecs,
      currentId: this.currentId,
      previewId: this.previewId ?? null,
      targetSecs: cur ? this.actualSecs(cur) : 0,
      overrunSecs: this.overrunSecs,
      adaptiveMode: this.planner.mode,
      talk: cur ? { id: cur.id, name: cur.name, section: cur.sectionTitle } : null,
      items: this.items,
      ...this.meta,
    };
  }

  _changed() {
    this.emit('change', this.snapshot());
  }
}

module.exports = { StageTimer };
