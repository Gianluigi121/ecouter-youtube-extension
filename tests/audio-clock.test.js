const test = require('node:test');
const assert = require('node:assert/strict');

const {
  Float32RingBuffer,
  PiecewiseMediaClock,
  robustLineFit,
} = require('../offscreen/audio-clock.js');

const SAMPLE_RATE = 16000;
const WALL_CLOCK_ORIGIN = 1_800_000_000_000;

function seedPcmAnchors(clock, seconds = 20) {
  const frameSamples = 320;
  for (let sample = 0; sample < SAMPLE_RATE * seconds; sample += frameSamples) {
    clock.addPcmFrame({
      startSample: sample,
      endSample: sample + frameSamples,
      startWallClockMs: WALL_CLOCK_ORIGIN + sample / SAMPLE_RATE * 1000,
      endWallClockMs: WALL_CLOCK_ORIGIN + (sample + frameSamples) / SAMPLE_RATE * 1000,
    });
  }
}

function observation(clock, captureSeconds, videoTime, options = {}) {
  return clock.observe({
    wallClockMs: WALL_CLOCK_ORIGIN + captureSeconds * 1000,
    videoTime,
    playbackRate: options.playbackRate ?? 1,
    paused: options.paused ?? false,
    seeking: options.seeking ?? false,
    event: options.event || 'sample',
    discontinuity: options.discontinuity ?? false,
  });
}

test('maps PCM samples at every supported playback rate', () => {
  [0.5, 1, 1.25, 1.5, 2].forEach((playbackRate) => {
    const clock = new PiecewiseMediaClock({ sampleRate: SAMPLE_RATE });
    seedPcmAnchors(clock);
    for (let second = 0; second <= 8; second += 0.125) {
      observation(clock, second, 7 + second * playbackRate, {
        playbackRate,
        event: second === 0 ? 'activation' : 'sample',
        discontinuity: second === 0,
      });
    }
    assert.equal(clock.snapshot().epochs.length, 1);
    assert.ok(Math.abs(clock.mapSample(SAMPLE_RATE * 8) - (7 + 8 * playbackRate)) < 0.002);
    assert.ok(Math.abs(clock.snapshot().currentEpoch.slope - playbackRate) < 0.002);
  });
});

test('opens new clock epochs for pause, resume, seek, rate, buffering, and residual jumps', () => {
  const clock = new PiecewiseMediaClock({ sampleRate: SAMPLE_RATE, maxResidualSeconds: 0.08 });
  seedPcmAnchors(clock);
  observation(clock, 0, 0, { event: 'activation', discontinuity: true });
  observation(clock, 1, 1);
  observation(clock, 2, 2);
  observation(clock, 2.1, 2.1, { event: 'pause', paused: true, discontinuity: true });
  observation(clock, 2.8, 2.1, { paused: true });
  observation(clock, 3, 2.1, { event: 'play', discontinuity: true });
  observation(clock, 4, 3.1);
  observation(clock, 4.2, 12, { event: 'seeked', discontinuity: true });
  observation(clock, 5.2, 13);
  observation(clock, 5.3, 13.1, { event: 'ratechange', playbackRate: 1.5, discontinuity: true });
  observation(clock, 6.3, 14.6, { playbackRate: 1.5 });
  observation(clock, 6.4, 14.75, { event: 'waiting', playbackRate: 1.5, discontinuity: true });
  observation(clock, 7, 14.75, { playbackRate: 1.5 });
  observation(clock, 7.1, 14.75, { event: 'playing', playbackRate: 1.5, discontinuity: true });
  observation(clock, 8.1, 16.25, { playbackRate: 1.5 });
  observation(clock, 8.2, 18, { playbackRate: 1.5 });

  const epochs = clock.snapshot().epochs;
  assert.deepEqual(
    epochs.map((epoch) => epoch.reason),
    ['initial', 'pause', 'play', 'seeked', 'ratechange', 'waiting', 'playing', 'clock-residual'],
  );
  assert.equal(epochs.find((epoch) => epoch.reason === 'pause').expectedSlope, 0);
  assert.equal(epochs.find((epoch) => epoch.reason === 'waiting').expectedSlope, 0);
  assert.equal(epochs.find((epoch) => epoch.reason === 'ratechange').expectedSlope, 1.5);
});

test('marks YouTube ad epochs non-running and resumes in a fresh content epoch', () => {
  const clock = new PiecewiseMediaClock({ sampleRate: SAMPLE_RATE });
  seedPcmAnchors(clock);
  observation(clock, 0, 20, { event: 'activation', discontinuity: true });
  observation(clock, 1, 21);
  clock.observe({
    wallClockMs: WALL_CLOCK_ORIGIN + 1100,
    videoTime: 0.1,
    playbackRate: 1,
    paused: false,
    seeking: false,
    adShowing: true,
    event: 'ad-transition',
    discontinuity: true,
  });
  clock.observe({
    wallClockMs: WALL_CLOCK_ORIGIN + 2100,
    videoTime: 21.1,
    playbackRate: 1,
    paused: false,
    seeking: false,
    adShowing: false,
    event: 'ad-transition',
    discontinuity: true,
  });

  const epochs = clock.snapshot().epochs;
  assert.deepEqual(epochs.map((epoch) => epoch.reason), ['initial', 'ad-transition', 'ad-transition']);
  assert.equal(epochs[1].adShowing, true);
  assert.equal(epochs[1].expectedSlope, 0);
  assert.equal(epochs[2].adShowing, false);
  assert.equal(epochs[2].expectedSlope, 1);
});

test('robust fit rejects a timing-message outlier without distorting the slope', () => {
  const points = Array.from({ length: 20 }, (_, index) => ({
    x: index * 0.2,
    y: 4 + index * 0.2 * 1.25 + (index % 2 ? 0.004 : -0.004),
  }));
  points[10].y += 1.4;
  const fit = robustLineFit(points, 1.25, 0.08);
  assert.ok(Math.abs(fit.slope - 1.25) < 0.01);
  assert.ok(Math.abs(fit.intercept - 4) < 0.01);
  assert.ok(fit.inlierCount >= 18);
});

test('rolling PCM retains at most twelve seconds and clears on a sample discontinuity', () => {
  const ring = new Float32RingBuffer(SAMPLE_RATE * 12);
  ring.push(new Float32Array(SAMPLE_RATE * 8).fill(0.1), 0);
  ring.push(new Float32Array(SAMPLE_RATE * 8).fill(0.2), SAMPLE_RATE * 8);
  assert.equal(ring.length, SAMPLE_RATE * 12);
  assert.equal(ring.startSample, SAMPLE_RATE * 4);
  assert.equal(ring.endSample, SAMPLE_RATE * 16);
  assert.equal(ring.toFloat32Array()[0], new Float32Array([0.1])[0]);

  ring.push(new Float32Array(320).fill(0.3), SAMPLE_RATE * 20);
  assert.equal(ring.length, 320);
  assert.equal(ring.startSample, SAMPLE_RATE * 20);
  assert.equal(ring.endSample, SAMPLE_RATE * 20 + 320);
});
