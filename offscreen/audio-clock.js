(function exposeEcouterAudioClock(root, factory) {
  'use strict';

  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EcouterAudioClock = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';

  const DEFAULT_SAMPLE_RATE = 16000;
  const DEFAULT_MAX_RESIDUAL_SECONDS = 0.08;
  const BOUNDARY_EVENTS = new Set([
    'play',
    'pause',
    'seeking',
    'seeked',
    'ratechange',
    'waiting',
    'stalled',
    'playing',
    'emptied',
    'durationchange',
    'ended',
    'audio-track-change',
    'ad-transition',
  ]);
  const NON_RUNNING_EVENTS = new Set(['pause', 'seeking', 'waiting', 'stalled', 'emptied', 'ended']);

  function finiteNumber(value, fallback = null) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
  }

  function median(values) {
    if (!values.length) return 0;
    const sorted = values.slice().sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2
      ? sorted[middle]
      : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  function leastSquares(points) {
    if (points.length < 2) return null;
    const meanX = points.reduce((total, point) => total + point.x, 0) / points.length;
    const meanY = points.reduce((total, point) => total + point.y, 0) / points.length;
    let numerator = 0;
    let denominator = 0;
    points.forEach((point) => {
      const deltaX = point.x - meanX;
      numerator += deltaX * (point.y - meanY);
      denominator += deltaX * deltaX;
    });
    if (denominator <= Number.EPSILON) return null;
    const slope = numerator / denominator;
    return { slope, intercept: meanY - slope * meanX };
  }

  function robustLineFit(points, expectedSlope, maxResidualSeconds) {
    if (!points.length) return { slope: expectedSlope, intercept: 0, inlierCount: 0 };
    if (points.length === 1) {
      return {
        slope: expectedSlope,
        intercept: points[0].y - expectedSlope * points[0].x,
        inlierCount: 1,
      };
    }

    const candidateSlopes = [];
    for (let left = 0; left < points.length; left += 1) {
      for (let right = left + 1; right < points.length; right += 1) {
        const deltaX = points[right].x - points[left].x;
        if (Math.abs(deltaX) >= 0.05) {
          candidateSlopes.push((points[right].y - points[left].y) / deltaX);
        }
      }
    }

    const slopeTolerance = Math.max(0.04, Math.abs(expectedSlope) * 0.12);
    const candidate = candidateSlopes.length ? median(candidateSlopes) : expectedSlope;
    const robustSlope = Math.max(
      expectedSlope - slopeTolerance,
      Math.min(expectedSlope + slopeTolerance, candidate),
    );
    const robustIntercept = median(points.map((point) => point.y - robustSlope * point.x));
    const residuals = points.map((point) => Math.abs(
      point.y - (robustIntercept + robustSlope * point.x),
    ));
    const residualMedian = median(residuals);
    const residualMad = median(residuals.map((value) => Math.abs(value - residualMedian)));
    const threshold = Math.max(
      0.012,
      Math.min(maxResidualSeconds, residualMedian + 3 * 1.4826 * residualMad),
    );
    const inliers = points.filter((point) => Math.abs(
      point.y - (robustIntercept + robustSlope * point.x),
    ) <= threshold);
    const refined = leastSquares(inliers);
    let slope = refined?.slope ?? robustSlope;
    slope = Math.max(
      expectedSlope - slopeTolerance,
      Math.min(expectedSlope + slopeTolerance, slope),
    );
    const intercept = inliers.length
      ? median(inliers.map((point) => point.y - slope * point.x))
      : robustIntercept;
    return { slope, intercept, inlierCount: inliers.length };
  }

  class Float32RingBuffer {
    constructor(maxSamples) {
      this.maxSamples = Math.max(1, Math.floor(finiteNumber(maxSamples, DEFAULT_SAMPLE_RATE * 12)));
      this.chunks = [];
      this.length = 0;
      this.startSample = null;
      this.endSample = null;
    }

    clear() {
      this.chunks = [];
      this.length = 0;
      this.startSample = null;
      this.endSample = null;
    }

    push(value, absoluteStartSample = this.endSample ?? 0) {
      const samples = value instanceof Float32Array ? value : new Float32Array(value || []);
      if (!samples.length) return;
      const start = Math.max(0, Math.floor(finiteNumber(absoluteStartSample, this.endSample ?? 0)));
      if (this.endSample !== null && start !== this.endSample) this.clear();
      const copy = samples.slice();
      this.chunks.push({ start, samples: copy });
      this.length += copy.length;
      this.startSample ??= start;
      this.endSample = start + copy.length;
      this.trim();
    }

    trim() {
      let excess = this.length - this.maxSamples;
      while (excess > 0 && this.chunks.length) {
        const first = this.chunks[0];
        if (first.samples.length <= excess) {
          excess -= first.samples.length;
          this.length -= first.samples.length;
          this.chunks.shift();
          continue;
        }
        first.start += excess;
        first.samples = first.samples.slice(excess);
        this.length -= excess;
        excess = 0;
      }
      this.startSample = this.chunks[0]?.start ?? null;
      this.endSample = this.chunks.length
        ? this.chunks[this.chunks.length - 1].start
          + this.chunks[this.chunks.length - 1].samples.length
        : null;
    }

    toFloat32Array(maxSamples = this.length) {
      const requested = Math.max(0, Math.min(this.length, Math.floor(finiteNumber(maxSamples, this.length))));
      const result = new Float32Array(requested);
      let writeOffset = requested;
      for (let index = this.chunks.length - 1; index >= 0 && writeOffset > 0; index -= 1) {
        const samples = this.chunks[index].samples;
        const count = Math.min(writeOffset, samples.length);
        writeOffset -= count;
        result.set(samples.subarray(samples.length - count), writeOffset);
      }
      return result;
    }

    sliceAbsolute(startSample, endSample) {
      const start = Math.floor(finiteNumber(startSample, -1));
      const end = Math.floor(finiteNumber(endSample, -1));
      if (start < 0 || end <= start || this.startSample === null || this.endSample === null
        || start < this.startSample || end > this.endSample) return new Float32Array();
      const result = new Float32Array(end - start);
      let written = 0;
      this.chunks.forEach((chunk) => {
        const chunkEnd = chunk.start + chunk.samples.length;
        const overlapStart = Math.max(start, chunk.start);
        const overlapEnd = Math.min(end, chunkEnd);
        if (overlapEnd <= overlapStart) return;
        const sourceStart = overlapStart - chunk.start;
        const targetStart = overlapStart - start;
        result.set(chunk.samples.subarray(sourceStart, sourceStart + overlapEnd - overlapStart), targetStart);
        written += overlapEnd - overlapStart;
      });
      return written === result.length ? result : new Float32Array();
    }
  }

  class PiecewiseMediaClock {
    constructor(options = {}) {
      this.sampleRate = Math.max(1, finiteNumber(options.sampleRate, DEFAULT_SAMPLE_RATE));
      this.maxResidualSeconds = Math.max(
        0.01,
        finiteNumber(options.maxResidualSeconds, DEFAULT_MAX_RESIDUAL_SECONDS),
      );
      this.maxObservations = Math.max(4, Math.floor(finiteNumber(options.maxObservations, 120)));
      this.maxPcmAnchors = Math.max(4, Math.floor(finiteNumber(options.maxPcmAnchors, 128)));
      this.reset(options.identity || {});
    }

    reset(identity = {}) {
      this.identity = {
        sessionId: String(identity.sessionId || ''),
        videoId: String(identity.videoId || ''),
        audioTrackId: String(identity.audioTrackId || 'youtube:active'),
      };
      this.epochs = [];
      this.currentEpoch = null;
      this.pcmAnchors = [];
      this.nextEpochId = 1;
    }

    addPcmFrame(frame = {}) {
      const startSample = finiteNumber(frame.startSample);
      const endSample = finiteNumber(frame.endSample);
      const startWallClockMs = finiteNumber(frame.startWallClockMs);
      const endWallClockMs = finiteNumber(frame.endWallClockMs);
      if ([startSample, endSample, startWallClockMs, endWallClockMs].some((value) => value === null)) {
        return false;
      }
      if (endSample <= startSample || endWallClockMs < startWallClockMs) return false;
      this.pcmAnchors.push(
        { sample: startSample, wallClockMs: startWallClockMs },
        { sample: endSample, wallClockMs: endWallClockMs },
      );
      if (this.pcmAnchors.length > this.maxPcmAnchors) {
        this.pcmAnchors.splice(0, this.pcmAnchors.length - this.maxPcmAnchors);
      }
      return true;
    }

    sampleAtWallClock(wallClockMs) {
      const wallClock = finiteNumber(wallClockMs);
      if (wallClock === null || !this.pcmAnchors.length) return null;
      let rightIndex = this.pcmAnchors.findIndex((anchor) => anchor.wallClockMs >= wallClock);
      if (rightIndex < 0) rightIndex = this.pcmAnchors.length - 1;
      const right = this.pcmAnchors[rightIndex];
      const left = this.pcmAnchors[Math.max(0, rightIndex - 1)];
      const deltaWallClock = right.wallClockMs - left.wallClockMs;
      if (deltaWallClock > 0) {
        return left.sample
          + ((wallClock - left.wallClockMs) / deltaWallClock) * (right.sample - left.sample);
      }
      return right.sample + ((wallClock - right.wallClockMs) / 1000) * this.sampleRate;
    }

    boundaryReason(observation, sample) {
      if (!this.currentEpoch) return 'initial';
      if (observation.discontinuity) return observation.event || 'discontinuity';
      if (BOUNDARY_EVENTS.has(observation.event)) return observation.event;
      if (Math.abs(observation.playbackRate - this.currentEpoch.playbackRate) > 0.0001) {
        return 'ratechange';
      }
      if (observation.paused !== this.currentEpoch.paused) return observation.paused ? 'pause' : 'play';
      if (observation.seeking !== this.currentEpoch.seeking) return observation.seeking ? 'seeking' : 'seeked';
      if (observation.adShowing !== this.currentEpoch.adShowing) return 'ad-transition';
      if (this.currentEpoch.observations.length >= 2) {
        const predicted = this.mapSample(sample, this.currentEpoch.epochId);
        if (predicted !== null && Math.abs(predicted - observation.videoTime) > this.maxResidualSeconds) {
          return 'clock-residual';
        }
      }
      return '';
    }

    startEpoch(observation, sample, reason) {
      const expectedSlope = observation.paused || observation.seeking || observation.adShowing
        || NON_RUNNING_EVENTS.has(observation.event)
        ? 0
        : observation.playbackRate;
      const epoch = {
        epochId: this.nextEpochId,
        reason,
        startSample: sample,
        lastSample: sample,
        startWallClockMs: observation.wallClockMs,
        playbackRate: observation.playbackRate,
        paused: observation.paused,
        seeking: observation.seeking,
        adShowing: observation.adShowing,
        expectedSlope,
        slope: expectedSlope,
        intercept: observation.videoTime - expectedSlope * (sample / this.sampleRate),
        inlierCount: 1,
        observations: [],
      };
      this.nextEpochId += 1;
      this.epochs.push(epoch);
      this.currentEpoch = epoch;
      return epoch;
    }

    observe(value = {}) {
      const observation = {
        wallClockMs: finiteNumber(value.wallClockMs),
        videoTime: finiteNumber(value.videoTime),
        playbackRate: Math.max(0, finiteNumber(value.playbackRate, 1)),
        paused: Boolean(value.paused),
        seeking: Boolean(value.seeking),
        adShowing: Boolean(value.adShowing),
        event: String(value.event || 'sample'),
        discontinuity: Boolean(value.discontinuity),
      };
      if (observation.wallClockMs === null || observation.videoTime === null) {
        return { accepted: false, reason: 'invalid-observation', state: this.snapshot() };
      }
      const sample = this.sampleAtWallClock(observation.wallClockMs);
      if (sample === null) {
        return { accepted: false, reason: 'no-pcm-anchor', state: this.snapshot() };
      }
      const reason = this.boundaryReason(observation, sample);
      const epoch = reason
        ? this.startEpoch(observation, sample, reason)
        : this.currentEpoch;
      epoch.lastSample = sample;
      epoch.observations.push({
        x: sample / this.sampleRate,
        y: observation.videoTime,
        wallClockMs: observation.wallClockMs,
      });
      if (epoch.observations.length > this.maxObservations) epoch.observations.shift();
      const fit = robustLineFit(epoch.observations, epoch.expectedSlope, this.maxResidualSeconds);
      epoch.slope = fit.slope;
      epoch.intercept = fit.intercept;
      epoch.inlierCount = fit.inlierCount;
      return { accepted: true, reason: reason || 'updated', state: this.snapshot() };
    }

    mapSample(value, epochId = null) {
      const sample = finiteNumber(value);
      if (sample === null || !this.epochs.length) return null;
      let epoch = epochId === null
        ? null
        : this.epochs.find((candidate) => candidate.epochId === epochId);
      if (!epoch) {
        epoch = this.epochs[0];
        this.epochs.forEach((candidate) => {
          if (candidate.startSample <= sample) epoch = candidate;
        });
      }
      return epoch.intercept + epoch.slope * (sample / this.sampleRate);
    }

    snapshot() {
      const summarize = (epoch) => epoch && ({
        epochId: epoch.epochId,
        reason: epoch.reason,
        startSample: epoch.startSample,
        lastSample: epoch.lastSample,
        startWallClockMs: epoch.startWallClockMs,
        playbackRate: epoch.playbackRate,
        paused: epoch.paused,
        seeking: epoch.seeking,
        adShowing: epoch.adShowing,
        expectedSlope: epoch.expectedSlope,
        slope: epoch.slope,
        intercept: epoch.intercept,
        observationCount: epoch.observations.length,
        inlierCount: epoch.inlierCount,
      });
      return {
        ...this.identity,
        sampleRate: this.sampleRate,
        currentEpochId: this.currentEpoch?.epochId ?? 0,
        currentEpoch: summarize(this.currentEpoch),
        epochs: this.epochs.map(summarize),
      };
    }
  }

  return {
    BOUNDARY_EVENTS,
    DEFAULT_SAMPLE_RATE,
    Float32RingBuffer,
    NON_RUNNING_EVENTS,
    PiecewiseMediaClock,
    median,
    robustLineFit,
  };
});
