(function runEcouterOffscreenAudioCapture() {
  'use strict';

  const CAPTURE_START = 'ecouter:audio-capture-start';
  const CAPTURE_STOP = 'ecouter:audio-capture-stop';
  const CAPTURE_STATUS_REQUEST = 'ecouter:audio-capture-status-request';
  const CAPTURE_STATE = 'ecouter:audio-capture-state';
  const CAPTURE_ENDED = 'ecouter:audio-capture-ended';
  const CLOCK_OBSERVATION = 'ecouter:audio-clock-observation';
  const CLOCK_STATE = 'ecouter:audio-clock-state';
  const IDENTITY_UPDATE = 'ecouter:audio-identity-update';
  const CHUNK_READY = 'ecouter:audio-chunk-ready';
  const LOCAL_TRANSCRIPT = 'ecouter:audio-local-transcript';
  const LOCAL_TRANSCRIPTION_STATE = 'ecouter:audio-local-transcription-state';
  const TARGET_SAMPLE_RATE = 16000;
  const FRAME_DURATION_MS = 20;
  const ROLLING_BUFFER_SECONDS = 12;
  // Full windows remain four seconds, but a pause, seek, playback-rate change,
  // or brief buffering event must not erase the speech immediately before the
  // clock epoch changes. Short finalized boundary windows are still useful to
  // streaming ASR and are reconciled with their neighbouring overlap server-side.
  const MIN_CHUNK_SECONDS = 0.5;
  const DEFAULT_CHUNK_SECONDS = 4;
  const DEFAULT_OVERLAP_SECONDS = 1;
  const MAX_LOCAL_TRANSCRIPTION_QUEUE = 12;
  const VOICED_RMS_THRESHOLD = 0.006;
  const LOCAL_TRANSCRIPTION_LANGUAGES = ['en', 'fr', 'de', 'es', 'ja'];
  const clockModule = globalThis.EcouterAudioClock;

  let activeCapture = null;

  function envelope(capture, epochId = null) {
    return {
      sessionId: capture.sessionId,
      tabId: capture.tabId,
      videoId: capture.videoId,
      audioTrackId: capture.audioTrackId,
      epochId: epochId ?? capture.clock.snapshot().currentEpochId,
    };
  }

  function notifyBackground(message) {
    const delivery = chrome.runtime.sendMessage({ target: 'background', ...message });
    delivery?.catch?.(() => undefined);
    return delivery;
  }

  function captureState(capture, active = true, reason = '') {
    return {
      type: CAPTURE_STATE,
      active,
      reason,
      ...envelope(capture),
      sampleRate: TARGET_SAMPLE_RATE,
      frameDurationMs: FRAME_DURATION_MS,
      rollingBufferSeconds: ROLLING_BUFFER_SECONDS,
      chunkDurationSeconds: capture.chunkSamples / TARGET_SAMPLE_RATE,
      chunkOverlapSeconds: capture.overlapSamples / TARGET_SAMPLE_RATE,
      cloudUploadEnabled: Boolean(capture.features.cloudUploadEnabled),
      localTranscriptionEnabled: Boolean(capture.features.localTranscriptionEnabled),
      sourceLanguageHint: capture.sourceLanguageHint,
      targetLanguage: capture.targetLanguage,
    };
  }

  function contextTimeToWallClock(capture, contextTime) {
    const now = performance.timeOrigin + performance.now();
    return now - (capture.audioContext.currentTime - contextTime) * 1000;
  }

  function joinSegments(segments, length) {
    const samples = new Float32Array(length);
    let offset = 0;
    segments.forEach((segment) => {
      samples.set(segment.samples, offset);
      offset += segment.samples.length;
    });
    return samples;
  }

  function pcm16Bytes(samples) {
    const bytes = new Uint8Array(samples.length * 2);
    const view = new DataView(bytes.buffer);
    samples.forEach((sample, index) => {
      const clamped = Math.max(-1, Math.min(1, sample));
      const value = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      view.setInt16(index * 2, value, true);
    });
    return bytes;
  }

  function bytesToBase64(bytes) {
    const blockSize = 0x8000;
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += blockSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + blockSize));
    }
    return btoa(binary);
  }

  function emptyChunkWindow(epoch = null) {
    return {
      epochId: Number(epoch?.epochId) || 0,
      playbackRate: Number(epoch?.playbackRate) || 1,
      running: Boolean(epoch && Number(epoch.expectedSlope) > 0),
      segments: [],
      length: 0,
      voicedSamples: 0,
      startSample: null,
      endSample: null,
    };
  }

  function recalculateWindow(window) {
    window.length = window.segments.reduce((total, segment) => total + segment.samples.length, 0);
    window.voicedSamples = window.segments.reduce(
      (total, segment) => total + (segment.rms >= VOICED_RMS_THRESHOLD ? segment.samples.length : 0),
      0,
    );
    window.startSample = window.segments[0]?.startSample ?? null;
    window.endSample = window.segments.at(-1)?.endSample ?? null;
    return window;
  }

  function trailingSegments(segments, requestedSamples) {
    let remaining = Math.max(0, requestedSamples);
    const trailing = [];
    for (let index = segments.length - 1; index >= 0 && remaining > 0; index -= 1) {
      const segment = segments[index];
      const count = Math.min(remaining, segment.samples.length);
      trailing.unshift({
        ...segment,
        startSample: segment.endSample - count,
        samples: segment.samples.slice(segment.samples.length - count),
      });
      remaining -= count;
    }
    return trailing;
  }

  function epochForId(capture, epochId) {
    return capture.clock.snapshot().epochs.find((epoch) => epoch.epochId === epochId) || null;
  }

  function nextSequence(capture, epochId) {
    const sequence = capture.sequenceByEpoch.get(epochId) || 0;
    capture.sequenceByEpoch.set(epochId, sequence + 1);
    return sequence;
  }

  function makeAudioBuffer(capture, samples) {
    const buffer = capture.audioContext.createBuffer(1, samples.length, TARGET_SAMPLE_RATE);
    buffer.copyToChannel(samples, 0);
    return buffer;
  }

  async function cleanupCaptureResources(capture) {
    const tracks = capture?.stream?.getTracks?.() || [];
    tracks.forEach((track) => {
      try { track.stop(); } catch {}
    });
    try { capture?.workletNode?.port?.postMessage({ type: 'stop' }); } catch {}
    try { capture?.sourceNode?.disconnect(); } catch {}
    try { capture?.workletNode?.disconnect(); } catch {}
    try { capture?.silentGain?.disconnect(); } catch {}
    try { await capture?.audioContext?.close(); } catch {}
  }

  function localJobMatchesCapture(capture, job) {
    return activeCapture === capture
      && capture.sessionId === job.identity.sessionId
      && capture.videoId === job.identity.videoId
      && capture.audioTrackId === job.identity.audioTrackId;
  }

  async function transcribeLocalJob(capture, job) {
    const local = capture.localTranscription;
    if (!local?.available || !localJobMatchesCapture(capture, job)) return;
    const { chunk, samples } = job;
    let modelSession = null;
    try {
      // `available` is the only state that cannot initiate a model download.
      // Recheck immediately before create because this work happens after the
      // original activation gesture.
      const availability = await LanguageModel.availability(local.options);
      if (availability !== 'available' || !localJobMatchesCapture(capture, job)) return;
      modelSession = await LanguageModel.create(local.options);
      if (!localJobMatchesCapture(capture, job)) return;
      const text = String(await modelSession.prompt([{
        role: 'user',
        content: [
          {
            type: 'text',
            value: 'Transcribe this audio verbatim in its spoken language. Return only the transcript.',
          },
          { type: 'audio', value: makeAudioBuffer(capture, samples) },
        ],
      }]) || '').trim();
      if (!text || !localJobMatchesCapture(capture, job)) return;
      notifyBackground({
        type: LOCAL_TRANSCRIPT,
        ...job.identity,
        epochId: chunk.epochId,
        sequence: chunk.sequence,
        source: 'chrome-language-model',
        status: 'provisional',
        timingStatus: 'estimated',
        finalizedAudio: true,
        startSample: chunk.sampleStart,
        endSample: chunk.sampleEnd,
        mediaTimeStart: chunk.mediaTimeStart,
        mediaTimeEnd: chunk.mediaTimeEnd,
        wordTimes: null,
        text,
      });
    } catch (error) {
      notifyBackground({
        type: LOCAL_TRANSCRIPTION_STATE,
        ...job.identity,
        epochId: chunk.epochId,
        state: 'error',
        error: error?.message || 'Local audio transcription failed.',
      });
    } finally {
      try {
        modelSession?.destroy?.();
      } catch {
        // Chrome may already have reclaimed the local model session.
      }
    }
  }

  async function drainLocalTranscriptionQueue(capture) {
    const local = capture.localTranscription;
    if (!local?.available || local.busy || activeCapture !== capture) return;
    local.busy = true;
    try {
      while (local.queue.length && activeCapture === capture) {
        const job = local.queue.shift();
        if (localJobMatchesCapture(capture, job)) {
          await transcribeLocalJob(capture, job);
        }
      }
    } finally {
      local.busy = false;
      // A job can arrive between the final empty check and clearing `busy`.
      if (local.queue.length && activeCapture === capture) {
        queueMicrotask(() => { void drainLocalTranscriptionQueue(capture); });
      }
    }
  }

  function enqueueLocalTranscription(capture, chunk, samples) {
    const local = capture.localTranscription;
    if (!local || (!local.available && !local.initializing)
      || activeCapture !== capture || chunk.voicedRatio < 0.08) return false;
    if (local.queue.length >= MAX_LOCAL_TRANSCRIPTION_QUEUE) {
      if (!local.backlogSignaled) {
        local.backlogSignaled = true;
        notifyBackground({
          type: LOCAL_TRANSCRIPTION_STATE,
          ...envelope(capture, chunk.epochId),
          state: 'backlog',
          error: 'Local transcription fell behind. Online audio verification continues when approved.',
        });
      }
      return false;
    }
    local.queue.push({
      identity: {
        sessionId: capture.sessionId,
        tabId: capture.tabId,
        videoId: capture.videoId,
        audioTrackId: capture.audioTrackId,
      },
      chunk: { ...chunk },
      samples: samples.slice(),
    });
    if (local.queue.length < Math.floor(MAX_LOCAL_TRANSCRIPTION_QUEUE / 2)) {
      local.backlogSignaled = false;
    }
    void drainLocalTranscriptionQueue(capture);
    return true;
  }

  async function prepareLocalTranscription(capture) {
    if (!capture.features.localTranscriptionEnabled) return;
    // Progressive enhancement only: Chrome's extension Prompt API minimum
    // does not guarantee the audio modality in this special offscreen Window,
    // and audio additionally depends on device/model availability. The bounded
    // cloud transport remains the reliable transcription path.
    if (!('LanguageModel' in globalThis)) {
      capture.localTranscription.initializing = false;
      capture.localTranscription.queue.length = 0;
      notifyBackground({
        type: LOCAL_TRANSCRIPTION_STATE,
        ...envelope(capture),
        state: 'unavailable',
      });
      return;
    }
    const options = {
      expectedInputs: [
        { type: 'text', languages: ['en'] },
        { type: 'audio' },
      ],
      expectedOutputs: [{ type: 'text', languages: LOCAL_TRANSCRIPTION_LANGUAGES }],
    };
    try {
      const availability = await LanguageModel.availability(options);
      if (activeCapture !== capture) return;
      if (availability !== 'available') {
        capture.localTranscription.initializing = false;
        capture.localTranscription.queue.length = 0;
        notifyBackground({
          type: LOCAL_TRANSCRIPTION_STATE,
          ...envelope(capture),
          state: 'unavailable',
          availability,
          downloadStarted: false,
        });
        return;
      }
      capture.localTranscription.available = true;
      capture.localTranscription.initializing = false;
      capture.localTranscription.options = options;
      notifyBackground({
        type: LOCAL_TRANSCRIPTION_STATE,
        ...envelope(capture),
        state: 'available',
        languages: LOCAL_TRANSCRIPTION_LANGUAGES,
      });
      void drainLocalTranscriptionQueue(capture);
    } catch (error) {
      if (activeCapture !== capture) return;
      capture.localTranscription.initializing = false;
      capture.localTranscription.queue.length = 0;
      notifyBackground({
        type: LOCAL_TRANSCRIPTION_STATE,
        ...envelope(capture),
        state: 'unavailable',
        error: error?.message || 'Local audio transcription could not be initialized.',
      });
    }
  }

  function finalizeChunkWindow(capture, reason = 'window-complete', retainOverlap = false) {
    const window = capture.chunkWindow;
    const epoch = epochForId(capture, window.epochId);
    const nextWindow = emptyChunkWindow(epoch);
    if (retainOverlap && capture.overlapSamples > 0) {
      nextWindow.segments = trailingSegments(window.segments, capture.overlapSamples);
      recalculateWindow(nextWindow);
    }
    capture.chunkWindow = nextWindow;
    // At a genuine media end prefer the 3–3.5s ring-buffer tail so the ASR sees
    // enough linguistic context. Other epoch boundaries may safely send 0.5s.
    const minimumSeconds = reason === 'natural-media-ended'
      && Number(capture.mediaDurationSeconds) >= 3
      ? 3
      : MIN_CHUNK_SECONDS;
    if (!window.running || window.length < TARGET_SAMPLE_RATE * minimumSeconds) return false;
    if (window.startSample === null || window.endSample === null || !window.epochId) return false;

    if (!epoch || epoch.paused || epoch.seeking || Number(epoch.expectedSlope) <= 0) return false;
    const mediaTimeStart = capture.clock.mapSample(window.startSample, window.epochId);
    const mediaTimeEnd = capture.clock.mapSample(window.endSample, window.epochId);
    if (!Number.isFinite(mediaTimeStart) || !Number.isFinite(mediaTimeEnd)
      || mediaTimeStart < 0 || mediaTimeEnd <= mediaTimeStart) return false;

    const samples = joinSegments(window.segments, window.length);
    const sequence = nextSequence(capture, window.epochId);
    const contentDurationSeconds = Number(capture.mediaDurationSeconds);
    const reachesContentEnd = Number.isFinite(contentDurationSeconds)
      && mediaTimeEnd >= contentDurationSeconds - 0.15
      && mediaTimeEnd <= contentDurationSeconds + 0.5;
    const terminalReason = reason === 'window-complete' || reason === 'natural-media-ended';
    const finalizeMap = !capture.terminalChunkEmitted
      && terminalReason
      && reachesContentEnd
      && !epoch.seeking;
    const chunk = {
      epochId: window.epochId,
      sequence,
      encoding: 'linear16',
      sampleRate: TARGET_SAMPLE_RATE,
      channels: 1,
      sampleStart: window.startSample,
      sampleEnd: window.endSample,
      mediaTimeStart,
      mediaTimeEnd,
      playbackRate: epoch.playbackRate,
      durationSeconds: samples.length / TARGET_SAMPLE_RATE,
      voicedRatio: window.voicedSamples / Math.max(1, window.length),
      finalized: true,
      sentenceComplete: finalizeMap,
      finalizeMap,
      contentDurationSeconds: Number.isFinite(contentDurationSeconds)
        ? contentDurationSeconds
        : null,
      reason,
    };
    if (finalizeMap) capture.terminalChunkEmitted = true;
    notifyBackground({
      type: CHUNK_READY,
      ...envelope(capture, window.epochId),
      ...chunk,
      audioBase64: bytesToBase64(pcm16Bytes(samples)),
    });
    enqueueLocalTranscription(capture, chunk, samples);
    return true;
  }

  function finalizeNaturalMediaEndFromRing(capture, epochId) {
    if (capture.terminalChunkEmitted) return false;
    const duration = Number(capture.mediaDurationSeconds);
    const epoch = epochForId(capture, epochId);
    const ring = capture.rollingPcm;
    if (!Number.isFinite(duration) || duration < 1 || !epoch
      || epoch.seeking || Number(epoch.slope) <= 0
      || ring.startSample === null || ring.endSample === null) return false;

    const durationSample = Math.round(
      ((duration - Number(epoch.intercept)) / Number(epoch.slope)) * TARGET_SAMPLE_RATE,
    );
    const endSample = Math.min(ring.endSample, Math.max(ring.startSample, durationSample));
    const epochStartSample = Math.max(ring.startSample, Math.ceil(Number(epoch.startSample) || 0));
    const availableSamples = endSample - epochStartSample;
    const terminalWindowSamples = Math.min(
      capture.chunkSamples,
      Math.round(3.5 * TARGET_SAMPLE_RATE),
      availableSamples,
    );
    if (terminalWindowSamples < MIN_CHUNK_SECONDS * TARGET_SAMPLE_RATE) return false;
    const startSample = endSample - terminalWindowSamples;
    const samples = ring.sliceAbsolute(startSample, endSample);
    if (samples.length !== terminalWindowSamples) return false;
    const mediaTimeStart = capture.clock.mapSample(startSample, epochId);
    const mediaTimeEnd = capture.clock.mapSample(endSample, epochId);
    if (!Number.isFinite(mediaTimeStart) || !Number.isFinite(mediaTimeEnd)
      || mediaTimeStart < 0 || mediaTimeEnd < duration - 0.15
      || mediaTimeEnd > duration + 0.5) return false;
    let sumSquares = 0;
    samples.forEach((sample) => { sumSquares += sample * sample; });
    const sequence = nextSequence(capture, epochId);
    const chunk = {
      epochId,
      sequence,
      encoding: 'linear16',
      sampleRate: TARGET_SAMPLE_RATE,
      channels: 1,
      sampleStart: startSample,
      sampleEnd: endSample,
      mediaTimeStart,
      mediaTimeEnd,
      playbackRate: epoch.playbackRate,
      durationSeconds: samples.length / TARGET_SAMPLE_RATE,
      voicedRatio: Math.sqrt(sumSquares / Math.max(1, samples.length)) >= VOICED_RMS_THRESHOLD ? 1 : 0,
      finalized: true,
      sentenceComplete: true,
      finalizeMap: true,
      contentDurationSeconds: duration,
      reason: 'natural-media-ended',
    };
    capture.terminalChunkEmitted = true;
    notifyBackground({
      type: CHUNK_READY,
      ...envelope(capture, epochId),
      ...chunk,
      audioBase64: bytesToBase64(pcm16Bytes(samples)),
    });
    enqueueLocalTranscription(capture, chunk, samples);
    return true;
  }

  function appendSegmentToWindow(capture, epoch, segment) {
    if (!epoch || Number(epoch.expectedSlope) <= 0 || epoch.paused || epoch.seeking
      || epoch.adShowing) return;
    if (!capture.chunkWindow.epochId) capture.chunkWindow = emptyChunkWindow(epoch);
    if (capture.chunkWindow.epochId !== epoch.epochId) {
      finalizeChunkWindow(capture, 'epoch-boundary');
      capture.chunkWindow = emptyChunkWindow(epoch);
    }

    let offset = 0;
    const maxSamples = capture.chunkSamples;
    while (offset < segment.samples.length) {
      const remaining = maxSamples - capture.chunkWindow.length;
      const count = Math.min(remaining, segment.samples.length - offset);
      const startSample = segment.startSample + offset;
      const part = {
        startSample,
        endSample: startSample + count,
        samples: segment.samples.slice(offset, offset + count),
        rms: segment.rms,
      };
      capture.chunkWindow.segments.push(part);
      capture.chunkWindow.length += count;
      capture.chunkWindow.startSample ??= part.startSample;
      capture.chunkWindow.endSample = part.endSample;
      if (part.rms >= VOICED_RMS_THRESHOLD) capture.chunkWindow.voicedSamples += count;
      offset += count;
      if (capture.chunkWindow.length === maxSamples) {
        finalizeChunkWindow(capture, 'window-complete', true);
      }
    }
  }

  function transitionChunkEpoch(capture, epoch, reason) {
    const window = capture.chunkWindow;
    if (!window.epochId || window.epochId === epoch.epochId) return;
    const cutoff = Math.max(0, Math.round(epoch.startSample));
    const before = [];
    const after = [];
    window.segments.forEach((segment) => {
      if (segment.endSample <= cutoff) {
        before.push(segment);
      } else if (segment.startSample >= cutoff) {
        after.push(segment);
      } else {
        const split = cutoff - segment.startSample;
        if (split > 0) {
          before.push({
            ...segment,
            endSample: cutoff,
            samples: segment.samples.slice(0, split),
          });
        }
        if (split < segment.samples.length) {
          after.push({
            ...segment,
            startSample: cutoff,
            samples: segment.samples.slice(split),
          });
        }
      }
    });
    window.segments = before;
    recalculateWindow(window);
    finalizeChunkWindow(capture, reason || 'epoch-boundary');
    capture.chunkWindow = emptyChunkWindow(epoch);
    after.forEach((segment) => appendSegmentToWindow(capture, epoch, segment));
  }

  function handlePcmFrame(capture, frame) {
    if (activeCapture !== capture || frame?.type !== 'pcm-frame') return;
    const samples = frame.samples instanceof Float32Array
      ? frame.samples
      : new Float32Array(frame.samples || []);
    if (!samples.length) return;
    const startWallClockMs = contextTimeToWallClock(capture, Number(frame.startContextTime));
    const endWallClockMs = contextTimeToWallClock(capture, Number(frame.endContextTime));
    capture.clock.addPcmFrame({
      startSample: frame.startSample,
      endSample: frame.endSample,
      startWallClockMs,
      endWallClockMs,
    });
    capture.rollingPcm.push(samples, frame.startSample);
    const epoch = capture.clock.snapshot().currentEpoch;
    if (!epoch) return;
    appendSegmentToWindow(capture, epoch, {
      samples,
      startSample: frame.startSample,
      endSample: frame.endSample,
      rms: Number(frame.rms) || 0,
    });
  }

  async function startCapture(message) {
    if (!clockModule) throw new Error('The audio clock module was not loaded.');
    if (!message.sessionId || !Number.isInteger(message.tabId) || !message.streamId) {
      throw new Error('Audio capture start requires a session, tab, and stream ID.');
    }
    if (activeCapture) await stopCapture('superseded');

    let stream = null;
    let audioContext = null;
    let sourceNode = null;
    let workletNode = null;
    let silentGain = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: message.streamId,
          },
        },
        video: false,
      });
      audioContext = new AudioContext({ latencyHint: 'interactive' });
      await audioContext.audioWorklet.addModule(chrome.runtime.getURL('offscreen/pcm-worklet.js'));
      sourceNode = audioContext.createMediaStreamSource(stream);

      // Tab capture mutes the tab's normal output. This direct connection is
      // the audible loopback recommended by Chrome for tabCapture streams.
      sourceNode.connect(audioContext.destination);

      workletNode = new AudioWorkletNode(audioContext, 'ecouter-pcm-framer', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: {
          targetSampleRate: TARGET_SAMPLE_RATE,
          frameDurationMs: FRAME_DURATION_MS,
        },
      });
      silentGain = audioContext.createGain();
      silentGain.gain.value = 0;
      sourceNode.connect(workletNode);
      workletNode.connect(silentGain);
      silentGain.connect(audioContext.destination);

      const features = {
        cloudUploadEnabled: message.features?.cloudUploadEnabled === true,
        localTranscriptionEnabled: message.features?.localTranscriptionEnabled === true,
        chunkDurationMs: Math.max(
          3000,
          Math.min(6000, Number(message.features?.chunkDurationMs) || DEFAULT_CHUNK_SECONDS * 1000),
        ),
        chunkOverlapMs: Math.max(
          0,
          Math.min(1000, Number(message.features?.chunkOverlapMs) || DEFAULT_OVERLAP_SECONDS * 1000),
        ),
      };
      const clock = new clockModule.PiecewiseMediaClock({
        sampleRate: TARGET_SAMPLE_RATE,
        identity: {
          sessionId: message.sessionId,
          videoId: message.videoId,
          audioTrackId: message.audioTrackId,
        },
      });
      const capture = {
        sessionId: String(message.sessionId),
        tabId: message.tabId,
        videoId: String(message.videoId || ''),
        audioTrackId: String(message.audioTrackId || 'youtube:active'),
        sourceLanguageHint: String(message.sourceLanguageHint || 'und'),
        targetLanguage: String(message.targetLanguage || 'en'),
        features,
        stream,
        audioContext,
        sourceNode,
        workletNode,
        silentGain,
        clock,
        chunkSamples: Math.round(features.chunkDurationMs / 1000 * TARGET_SAMPLE_RATE),
        overlapSamples: Math.round(features.chunkOverlapMs / 1000 * TARGET_SAMPLE_RATE),
        rollingPcm: new clockModule.Float32RingBuffer(TARGET_SAMPLE_RATE * ROLLING_BUFFER_SECONDS),
        chunkWindow: emptyChunkWindow(),
        sequenceByEpoch: new Map(),
        mediaDurationSeconds: null,
        terminalChunkEmitted: false,
        localTranscription: {
          available: false,
          initializing: features.localTranscriptionEnabled,
          busy: false,
          options: null,
          queue: [],
          backlogSignaled: false,
        },
      };
      activeCapture = capture;
      workletNode.port.onmessage = (event) => handlePcmFrame(capture, event.data);
      stream.getAudioTracks().forEach((track) => {
        track.addEventListener('ended', () => {
          if (activeCapture === capture) void stopCapture('track-ended', capture.sessionId);
        }, { once: true });
      });
      await audioContext.resume();
      notifyBackground(captureState(capture, true, 'activated'));
      void prepareLocalTranscription(capture);
      return { ok: true, state: captureState(capture, true, 'activated') };
    } catch (error) {
      await cleanupCaptureResources({
        stream,
        sourceNode,
        workletNode,
        silentGain,
        audioContext,
      });
      throw error;
    }
  }

  async function stopCapture(reason = 'deactivated', expectedSessionId = '', notifyEnded = true) {
    const capture = activeCapture;
    if (!capture) return { ok: true, stopped: false };
    if (expectedSessionId && expectedSessionId !== capture.sessionId) {
      return { ok: false, stale: true, error: 'The stop request belongs to a stale audio session.' };
    }
    activeCapture = null;
    // Stop the privacy-sensitive media tracks first, and isolate every cleanup
    // operation so one reclaimed Web Audio node cannot skip the rest.
    await cleanupCaptureResources(capture);
    capture.rollingPcm.clear();
    capture.chunkWindow.segments = [];
    capture.sequenceByEpoch.clear();
    capture.terminalChunkEmitted = false;
    capture.localTranscription.queue.length = 0;
    if (notifyEnded) {
      notifyBackground({
        type: CAPTURE_ENDED,
        ...envelope(capture),
        reason,
      });
    }
    return { ok: true, stopped: true, state: captureState(capture, false, reason) };
  }

  function updateIdentity(message) {
    const capture = activeCapture;
    const next = message.nextSession || {};
    if (!capture || message.sessionId !== capture.sessionId
      || message.videoId !== capture.videoId || message.audioTrackId !== capture.audioTrackId) {
      return { ok: false, stale: true, error: 'The identity update belongs to a stale audio session.' };
    }
    if (!next.sessionId || next.videoId !== capture.videoId || !next.audioTrackId) {
      return { ok: false, error: 'The replacement audio identity is incomplete.' };
    }
    capture.rollingPcm.clear();
    capture.chunkWindow.segments = [];
    capture.sequenceByEpoch.clear();
    capture.terminalChunkEmitted = false;
    capture.localTranscription.queue.length = 0;
    capture.localTranscription.backlogSignaled = false;
    capture.sessionId = String(next.sessionId);
    capture.audioTrackId = String(next.audioTrackId);
    capture.sourceLanguageHint = String(next.sourceLanguageHint || 'und');
    capture.targetLanguage = String(next.targetLanguage || 'en');
    capture.clock.reset({
      sessionId: capture.sessionId,
      videoId: capture.videoId,
      audioTrackId: capture.audioTrackId,
    });
    capture.chunkWindow = emptyChunkWindow();
    const reason = next.audioTrackId === message.audioTrackId
      ? 'audio-language-change'
      : 'audio-track-change';
    const state = captureState(capture, true, reason);
    notifyBackground(state);
    return { ok: true, state };
  }

  function observeClock(message) {
    const capture = activeCapture;
    if (!capture || message.sessionId !== capture.sessionId || message.videoId !== capture.videoId
      || message.audioTrackId !== capture.audioTrackId) {
      return { ok: false, stale: true, error: 'The clock observation belongs to a stale audio session.' };
    }
    const observation = message.observation || {};
    const duration = Number(observation.duration);
    if (Number.isFinite(duration) && duration >= 1) capture.mediaDurationSeconds = duration;
    const naturalMediaEnded = observation.event === 'ended'
      && observation.seeking !== true
      && observation.paused === true
      && Number.isFinite(duration)
      && Math.abs(Number(observation.videoTime) - duration) <= 0.5;
    const previousEpochId = capture.clock.snapshot().currentEpochId;
    const result = capture.clock.observe(observation);
    if (result.accepted) {
      const currentEpoch = result.state.currentEpoch;
      if (previousEpochId && currentEpoch?.epochId !== previousEpochId) {
        transitionChunkEpoch(
          capture,
          currentEpoch,
          naturalMediaEnded ? 'natural-media-ended' : result.reason,
        );
      } else if (!capture.chunkWindow.epochId && currentEpoch) {
        capture.chunkWindow = emptyChunkWindow(currentEpoch);
      }
      if (result.reason === 'ad-transition') {
        // The clock observer can notice the YouTube ad class up to one sample
        // interval after audio switches. Never let those samples feed a later
        // natural-end tail; content PCM begins a fresh ring after the ad.
        capture.rollingPcm.clear();
      }
      if (naturalMediaEnded && previousEpochId && !capture.terminalChunkEmitted) {
        finalizeNaturalMediaEndFromRing(capture, previousEpochId);
      }
      const state = {
        type: CLOCK_STATE,
        ...envelope(capture, result.state.currentEpochId),
        state: result.state,
      };
      notifyBackground(state);
    }
    return { ok: result.accepted, reason: result.reason, state: result.state };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.target !== 'offscreen') return false;
    let operation;
    if (message.type === CAPTURE_START) operation = startCapture(message);
    else if (message.type === CAPTURE_STOP) {
      operation = stopCapture(message.reason, message.sessionId, message.notifyEnded !== false);
    } else if (message.type === CAPTURE_STATUS_REQUEST) {
      operation = Promise.resolve({
        ok: true,
        state: activeCapture ? captureState(activeCapture) : { type: CAPTURE_STATE, active: false },
      });
    } else if (message.type === CLOCK_OBSERVATION) {
      operation = Promise.resolve(observeClock(message));
    } else if (message.type === IDENTITY_UPDATE) {
      operation = Promise.resolve(updateIdentity(message));
    } else {
      return false;
    }
    operation.then(sendResponse).catch((error) => sendResponse({
      ok: false,
      error: error?.message || 'The offscreen audio operation failed.',
    }));
    return true;
  });

  window.addEventListener('beforeunload', () => {
    activeCapture?.stream.getTracks().forEach((track) => track.stop());
  });
})();
