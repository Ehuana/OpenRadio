(() => {
  'use strict';

  const DRIFT_TOLERANCE = 2;       // seconds of drift before a resync seek
  const RESYNC_INTERVAL = 10_000;  // ms between drift checks
  const DEFAULT_VOLUME = 0.8;

  const DURATION_TOLERANCE = 2;    // seconds before browser duration overrides the manifest
  const FOREGROUND_RESYNC_DELAY = 350;      // ms after foregrounding before checking
  const FOREGROUND_RESYNC_MAX_ATTEMPTS = 8; // bounded retries while media becomes ready

  const HAVE_FUTURE_DATA =
    typeof HTMLMediaElement !== 'undefined' ? HTMLMediaElement.HAVE_FUTURE_DATA : 3;

  const MAX_RETRIES = 2;           // bounded recovery attempts per failure streak
  const RETRY_BASE_DELAY = 1200;   // ms; multiplied by attempt number
  const STALL_TIMEOUT = 3500;      // ms before a stalled/waiting stream is retried
  const METADATA_TIMEOUT = 20_000; // ms before delayed metadata is treated as failure

  const STATIC_DURATION = 0.3;     // seconds
  const STATIC_VOLUME = 0.035;     // low-volume tuning burst

  const STORAGE_VOLUME = 'openradio.volume';
  const STORAGE_STATION = 'openradio.station';

  const el = {
    audio: document.getElementById('player'),
    backdrop: document.getElementById('backdrop'),
    cover: document.getElementById('cover'),
    name: document.getElementById('stationName'),
    livePos: document.getElementById('livePos'),
    status: document.getElementById('status'),
    hint: document.getElementById('hint'),
    playPause: document.getElementById('playPause'),
    prev: document.getElementById('prev'),
    next: document.getElementById('next'),
    strip: document.getElementById('stationStrip'),
    clock: document.getElementById('clock'),
    volume: document.getElementById('volume'),
    error: document.getElementById('playbackError'),
    errorText: document.getElementById('playbackErrorText'),
    retry: document.getElementById('retryPlayback'),
    trackTitle: document.getElementById('trackTitle'),
  };

  const audio = el.audio;
  audio.loop = true;

  const state = {
    stations: [],
    index: 0,
    playing: false,
    pendingGesture: false,
    hasInteracted: false,
    tuneToken: 0,
    resyncTimer: null,
    clockTimer: null,
    stripButtons: [],
    retryCount: 0,
    retryTimer: null,
    stallTimer: null,
    audioContext: null,
    audioUnavailable: false,
    staticBurst: null,
    lastMediaPositionUpdate: 0,
    runtimeDurations: new Map(),
    metadataWaiters: 0,
    recovering: false,
    buffering: false,
    foregroundResyncTimer: null,
    foregroundPending: false,
    tracklists: {},
    activeTrackSignature: '',
  };

  function currentStation() {
    return state.stations[state.index] || null;
  }

  // Manifest duration stays authoritative unless the browser reports a
  // finite, positive duration that differs by more than DURATION_TOLERANCE.
  function getStationDuration(station) {
    const override = state.runtimeDurations.get(station.id);
    return Number.isFinite(override) && override > 0 ? override : station.duration;
  }

  function livePosition(station) {
    const duration = getStationDuration(station);
    return ((Date.now() / 1000) + station.offset) % duration;
  }

  function recordBrowserDuration(station) {
    const reported = audio.duration;
    if (!Number.isFinite(reported) || reported <= 0) return;

    const previous = state.runtimeDurations.get(station.id);
    const difference = reported - station.duration;

    if (Math.abs(difference) > DURATION_TOLERANCE) {
      state.runtimeDurations.set(station.id, reported);
      if (previous === undefined || Math.abs(previous - reported) > 0.01) {
        console.warn(
          `[OpenRadio] "${station.name}" browser duration ${reported.toFixed(2)}s ` +
            `differs from manifest ${station.duration}s by ${difference.toFixed(2)}s; ` +
            'using browser duration for live sync.'
        );
      }
    } else if (previous !== undefined) {
      state.runtimeDurations.delete(station.id);
    }
  }

  function clampToMediaDuration(seconds) {
    const mediaDuration =
      Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null;
    if (!mediaDuration) return Math.max(0, seconds);
    return Math.min(Math.max(0, seconds), Math.max(0, mediaDuration - 0.05));
  }

  function formatTime(seconds) {
    const total = Math.max(0, Math.floor(seconds || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function setStatus(message) {
    el.status.textContent = message;
  }

  function readStorage(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (err) {
      return null;
    }
  }

  function writeStorage(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (err) {
      /* storage may be unavailable (private mode, file://) */
    }
  }

  function readStoredNumber(key) {
    const raw = readStorage(key);
    if (raw === null || raw === '') return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }

  /* --- Web Audio tuning static ------------------------------------------- */

  function ensureAudioContext() {
    if (state.audioUnavailable) return null;
    if (state.audioContext) return state.audioContext;

    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) {
      state.audioUnavailable = true;
      return null;
    }

    try {
      state.audioContext = new Ctor();
    } catch (err) {
      state.audioUnavailable = true;
      return null;
    }
    return state.audioContext;
  }

  function resumeAudioContext(ctx) {
    if (!ctx || ctx.state !== 'suspended') return;
    try {
      const result = ctx.resume();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (err) {
      /* resume can be rejected outside a gesture */
    }
  }

  // Must be called synchronously from a DOM gesture handler.
  function primeAudioContext() {
    const ctx = ensureAudioContext();
    resumeAudioContext(ctx);
  }

  function stopStaticBurst() {
    const burst = state.staticBurst;
    state.staticBurst = null;
    if (!burst) return;
    try {
      burst.source.stop();
    } catch (err) {
      /* already stopped */
    }
    try {
      burst.source.disconnect();
    } catch (err) {
      /* already disconnected */
    }
    try {
      burst.filter.disconnect();
    } catch (err) {
      /* already disconnected */
    }
    try {
      burst.gain.disconnect();
    } catch (err) {
      /* already disconnected */
    }
  }

  function playStaticBurst() {
    const ctx = state.audioContext;
    if (!ctx || state.audioUnavailable) return;

    resumeAudioContext(ctx);
    stopStaticBurst();

    try {
      const frames = Math.max(1, Math.floor(ctx.sampleRate * STATIC_DURATION));
      const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
      const samples = buffer.getChannelData(0);
      for (let i = 0; i < frames; i += 1) {
        const progress = i / frames;
        const envelope =
          Math.min(1, progress * 14) * Math.min(1, (1 - progress) * 5);
        samples[i] = (Math.random() * 2 - 1) * envelope;
      }

      const source = ctx.createBufferSource();
      source.buffer = buffer;

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = 2600;
      filter.Q.value = 0.8;

      const gain = ctx.createGain();
      gain.gain.value = STATIC_VOLUME;

      source.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);

      const burst = { source, filter, gain };
      state.staticBurst = burst;

      source.onended = () => {
        if (state.staticBurst === burst) state.staticBurst = null;
        try {
          source.disconnect();
        } catch (err) {
          /* ignore */
        }
        try {
          filter.disconnect();
        } catch (err) {
          /* ignore */
        }
        try {
          gain.disconnect();
        } catch (err) {
          /* ignore */
        }
      };

      source.start();
      source.stop(ctx.currentTime + STATIC_DURATION + 0.03);
    } catch (err) {
      // Web Audio can fail (unsupported context, exhausted resources); never
      // let it block station playback.
      stopStaticBurst();
    }
  }

  /* --- Media Session ----------------------------------------------------- */

  function updateMediaMetadata(station, trackTitle) {
    if (!('mediaSession' in navigator) || typeof window.MediaMetadata !== 'function') {
      return;
    }
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: trackTitle || station.name,
        artist: station.name,
        album: 'OpenRadio',
        artwork: [
          {
            src: new URL(encodeURI(station.cover), document.baseURI).href,
          },
        ],
      });
    } catch (err) {
      /* MediaMetadata construction can throw in unsupported contexts */
    }
  }

  function validateTracklists(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};

    const out = {};
    for (const [key, list] of Object.entries(data)) {
      const id = Number(key);
      if (!Number.isFinite(id) || !Array.isArray(list)) continue;

      const tracks = [];
      for (const track of list) {
        if (!track || typeof track !== 'object') continue;
        const start = Number(track.start);
        if (!Number.isFinite(start) || start < 0) continue;
        if (typeof track.title !== 'string' || !track.title) continue;
        tracks.push({ start, title: track.title });
      }
      out[id] = tracks.sort((a, b) => a.start - b.start);
    }
    return out;
  }

  function resolveActiveTrack(station, currentLiveOffset) {
    const tracks = state.tracklists[station.id];
    if (!Array.isArray(tracks) || tracks.length === 0) return null;

    let active = null;
    for (const track of tracks) {
      if (track.start <= currentLiveOffset) active = track;
      else break;
    }
    return active;
  }

  function updateNowPlaying(force) {
    const station = currentStation();
    if (!station) return;

    const currentLiveOffset = livePosition(station);
    const track = resolveActiveTrack(station, currentLiveOffset);
    const title = track ? track.title : 'Live Broadcast';
    const signature =
      station.id +
      '|' +
      (track ? track.start : 'none') +
      '|' +
      (track ? track.title : '');

    if (!force && signature === state.activeTrackSignature) return;
    state.activeTrackSignature = signature;

    if (el.trackTitle && el.trackTitle.textContent !== title) {
      el.trackTitle.textContent = title;
    }

    updateMediaMetadata(station, track ? track.title : null);
  }

  function updateMediaPlaybackState() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state.playing ? 'playing' : 'paused';
    } catch (err) {
      /* ignore */
    }
  }

  function updateMediaPositionState(force) {
    if (!('mediaSession' in navigator)) return;
    const session = navigator.mediaSession;
    if (typeof session.setPositionState !== 'function') return;

    const now = Date.now();
    if (!force && now - state.lastMediaPositionUpdate < 900) return;

    const station = currentStation();
    if (!station) return;

    state.lastMediaPositionUpdate = now;
    const duration =
      Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : getStationDuration(station);
    const rawPosition = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const position = Math.min(Math.max(rawPosition, 0), Math.max(0, duration - 0.1));

    try {
      session.setPositionState({
        duration,
        playbackRate: audio.playbackRate || 1,
        position,
      });
    } catch (err) {
      /* unsupported or invalid state */
    }
  }

  function setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const session = navigator.mediaSession;
    if (typeof session.setActionHandler !== 'function') return;

    const handlers = {
      play: handleMediaPlay,
      pause: pausePlayback,
      previoustrack: () => {
        state.hasInteracted = true;
        step(-1, { burst: true });
      },
      nexttrack: () => {
        state.hasInteracted = true;
        step(1, { burst: true });
      },
      seekto: handleMediaSeek,
      seekbackward: handleMediaSeek,
      seekforward: handleMediaSeek,
    };

    Object.keys(handlers).forEach((action) => {
      try {
        session.setActionHandler(action, handlers[action]);
      } catch (err) {
        /* action not supported by this browser */
      }
    });
  }

  function handleMediaPlay() {
    if (!state.stations.length || !audio.paused) return;
    const token = state.tuneToken;
    seekToLive(token, currentStation()).then((ok) => {
      if (ok && token === state.tuneToken) tryPlay(token);
    });
  }

  function handleMediaSeek() {
    if (!state.stations.length) return;
    const station = currentStation();
    if (!station) return;

    const target = clampToMediaDuration(livePosition(station));
    try {
      audio.currentTime = target;
    } catch (err) {
      return;
    }

    renderLivePos();
    updateMediaPositionState(true);
  }

  /* --- Rendering --------------------------------------------------------- */

  function renderPlaying() {
    el.playPause.setAttribute('aria-pressed', String(state.playing));
    el.playPause.setAttribute('aria-label', state.playing ? 'Pause' : 'Play');
    document.body.classList.toggle('is-playing', state.playing);
    updateMediaPlaybackState();
  }

  function renderLivePos() {
    const station = currentStation();
    if (!station) return;
    const pos =
      audio.readyState >= 1 && Number.isFinite(audio.currentTime)
        ? audio.currentTime
        : livePosition(station);
    el.livePos.textContent = `${formatTime(pos)} / ${formatTime(getStationDuration(station))}`;
    updateNowPlaying(false);
    updateMediaPositionState(false);
  }

  function renderActiveStation() {
    state.stripButtons.forEach((button, index) => {
      button.setAttribute('aria-current', index === state.index ? 'true' : 'false');
    });
  }

  function scrollActiveIntoView(behavior) {
    const button = state.stripButtons[state.index];
    if (!button) return;

    const stripRect = el.strip.getBoundingClientRect();
    if (!stripRect.width) return;

    const buttonRect = button.getBoundingClientRect();
    const delta =
      buttonRect.left + buttonRect.width / 2 - (stripRect.left + stripRect.width / 2);
    if (Math.abs(delta) < 2) return;

    el.strip.scrollTo({ left: el.strip.scrollLeft + delta, behavior: behavior || 'smooth' });
  }

  function renderStation() {
    const station = currentStation();
    if (!station) return;

    const coverUrl = encodeURI(station.cover);
    el.name.textContent = station.name;
    el.cover.src = coverUrl;
    el.cover.alt = `${station.name} cover art`;
    el.backdrop.src = coverUrl;
    document.title = `${station.name} — OpenRadio`;

    writeStorage(STORAGE_STATION, String(station.id));
    renderLivePos();
    renderActiveStation();
  }

  /* --- Error / retry ----------------------------------------------------- */

  function showPlaybackError(message) {
    el.errorText.textContent = message || 'This station could not be played.';
    el.error.hidden = false;
  }

  function hidePlaybackError() {
    el.error.hidden = true;
  }

  function clearRetryTimer() {
    if (!state.retryTimer) return;
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }

  function clearStallTimer() {
    if (!state.stallTimer) return;
    clearTimeout(state.stallTimer);
    state.stallTimer = null;
  }

  function handleMediaFailure(reason) {
    if (!state.stations.length) return;
    if (state.retryTimer) return;

    if (state.retryCount >= MAX_RETRIES) {
      clearStallTimer();
      showPlaybackError(`${reason}. Check your connection, then retry.`);
      setStatus('Playback error. Retry available.');
      return;
    }

    state.retryCount += 1;
    const attempt = state.retryCount;
    const token = state.tuneToken;
    setStatus(`Reconnecting… (${attempt}/${MAX_RETRIES})`);

    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      if (token !== state.tuneToken) return;
      recoverPlayback();
    }, RETRY_BASE_DELAY * attempt);
  }

  async function recoverPlayback() {
    const station = currentStation();
    if (!station) return;

    state.recovering = true;
    clearForegroundResync();
    const token = ++state.tuneToken;
    clearStallTimer();
    hidePlaybackError();
    setStatus(`Reconnecting ${station.name}…`);

    try {
      audio.src = encodeURI(station.audio);
      audio.load();

      const ok = await seekToLive(token, station);
      if (!ok || token !== state.tuneToken) return;
      await tryPlay(token);
    } finally {
      state.recovering = false;
    }
  }

  function armStallTimer() {
    if (state.stallTimer) return;
    if (audio.paused || !state.playing) return;

    const token = state.tuneToken;
    state.stallTimer = setTimeout(() => {
      state.stallTimer = null;
      if (token !== state.tuneToken) return;
      if (audio.paused) return;
      handleMediaFailure('The stream stalled');
    }, STALL_TIMEOUT);
  }

  /* --- Playback engine --------------------------------------------------- */

  function waitForMetadata() {
    return new Promise((resolve) => {
      if (audio.readyState >= 1) {
        resolve(true);
        return;
      }

      let settled = false;
      const timeout = setTimeout(() => finish(false), METADATA_TIMEOUT);

      function cleanup() {
        clearTimeout(timeout);
        audio.removeEventListener('loadedmetadata', onLoaded);
        audio.removeEventListener('error', onError);
      }

      function finish(ok) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ok);
      }

      function onLoaded() {
        finish(true);
      }

      function onError() {
        finish(false);
      }

      audio.addEventListener('loadedmetadata', onLoaded);
      audio.addEventListener('error', onError);
    });
  }

  async function seekToLive(token, station) {
    if (!station) return false;

    state.metadataWaiters += 1;
    let ready = false;
    try {
      ready = await waitForMetadata();
    } finally {
      state.metadataWaiters -= 1;
    }

    if (token !== state.tuneToken) return false;
    if (!ready) {
      handleMediaFailure(`Could not load ${station.name}`);
      return false;
    }

    recordBrowserDuration(station);

    const target = clampToMediaDuration(livePosition(station));
    try {
      audio.currentTime = target;
    } catch (err) {
      setStatus(`Could not seek ${station.name}: ${err.message}`);
      return false;
    }
    el.livePos.textContent =
      `${formatTime(target)} / ${formatTime(getStationDuration(station))}`;
    setStatus(`Live @ ${formatTime(target)} · offset ${station.offset}s`);
    updateNowPlaying(false);
    updateMediaPositionState(true);
    return true;
  }

  async function tryPlay(token) {
    if (token !== state.tuneToken) return false;
    try {
      await audio.play();
      if (token !== state.tuneToken) return false;
      state.playing = true;
      state.pendingGesture = false;
      el.hint.hidden = true;
      renderPlaying();
      updateMediaPositionState(true);
      setStatus(`Playing · ${currentStation().name}`);
      return true;
    } catch (err) {
      // AbortError means a newer tune-in superseded this play() request.
      if (err && err.name === 'AbortError') return false;
      state.playing = false;
      renderPlaying();
      if (err && err.name === 'NotAllowedError') {
        state.pendingGesture = true;
        setStatus('Autoplay blocked. Press Play to listen.');
        el.hint.hidden = false;
      } else {
        setStatus(`Playback failed: ${err && err.message ? err.message : err}`);
        handleMediaFailure('Playback failed');
      }
      return false;
    }
  }

  async function tuneIn(index, { autoplay, burst = false }) {
    if (!state.stations.length) return;

    const nextIndex = (index + state.stations.length) % state.stations.length;
    if (nextIndex !== state.index) state.retryCount = 0;
    state.index = nextIndex;

    clearRetryTimer();
    clearStallTimer();
    clearForegroundResync();
    hidePlaybackError();
    state.buffering = false;

    const token = ++state.tuneToken;
    const station = currentStation();

    // Runs synchronously inside the triggering gesture, before any await.
    if (burst && autoplay) playStaticBurst();

    renderStation();
    scrollActiveIntoView(state.hasInteracted ? 'smooth' : 'auto');
    setStatus(`Tuning ${station.name}…`);

    audio.src = encodeURI(station.audio);
    audio.load();

    const ok = await seekToLive(token, station);
    if (!ok || token !== state.tuneToken) return;

    if (autoplay) {
      await tryPlay(token);
    } else {
      state.playing = false;
      renderPlaying();
      setStatus(`Ready @ live · ${station.name}`);
    }
  }

  function pausePlayback() {
    if (!audio.paused) audio.pause();
    state.playing = false;
    state.pendingGesture = false;
    clearStallTimer();
    clearRetryTimer();
    clearForegroundResync();
    renderPlaying();
    const station = currentStation();
    setStatus(`Paused${station ? ` · ${station.name}` : ''}`);
  }

  async function togglePlay() {
    if (!state.stations.length) return;

    if (audio.paused) {
      state.retryCount = 0;
      clearRetryTimer();
      clearStallTimer();
      hidePlaybackError();
      const token = state.tuneToken;
      const ok = await seekToLive(token, currentStation());
      if (!ok || token !== state.tuneToken) return;
      await tryPlay(token);
    } else {
      pausePlayback();
    }
  }

  function step(delta, options = {}) {
    const autoplay = !audio.paused || state.playing || state.pendingGesture;
    tuneIn(state.index + delta, { autoplay, burst: Boolean(options.burst) });
  }

  function canResync() {
    return (
      state.playing &&
      !audio.paused &&
      !state.recovering &&
      !state.retryTimer &&
      state.metadataWaiters === 0 &&
      !state.buffering &&
      document.visibilityState === 'visible' &&
      audio.readyState >= HAVE_FUTURE_DATA
    );
  }

  function resync() {
    if (!canResync()) return false;

    const station = currentStation();
    if (!station) return false;

    const expected = livePosition(station);
    if (Math.abs(audio.currentTime - expected) <= DRIFT_TOLERANCE) return true;

    const target = clampToMediaDuration(expected);
    try {
      audio.currentTime = target;
      updateNowPlaying(false);
      updateMediaPositionState(true);
      return true;
    } catch (err) {
      setStatus(`Resync failed: ${err.message}`);
      return false;
    }
  }

  function startResync() {
    if (state.resyncTimer) return;
    state.resyncTimer = setInterval(() => {
      resync();
    }, RESYNC_INTERVAL);
  }

  function clearForegroundResync() {
    if (state.foregroundResyncTimer) {
      clearTimeout(state.foregroundResyncTimer);
      state.foregroundResyncTimer = null;
    }
    state.foregroundPending = false;
  }

  function scheduleForegroundResync(attempt) {
    if (state.foregroundResyncTimer) return;
    if (document.visibilityState !== 'visible') return;

    state.foregroundResyncTimer = setTimeout(() => {
      state.foregroundResyncTimer = null;

      if (document.visibilityState !== 'visible') return;
      if (!state.foregroundPending) return;
      if (!state.playing || audio.paused) {
        state.foregroundPending = false;
        return;
      }

      if (canResync()) {
        state.foregroundPending = false;
        resync();
        return;
      }

      if (attempt + 1 < FOREGROUND_RESYNC_MAX_ATTEMPTS) {
        scheduleForegroundResync(attempt + 1);
      }
    }, attempt === 0 ? FOREGROUND_RESYNC_DELAY : FOREGROUND_RESYNC_DELAY * 1.5);
  }

  // Idempotent: repeated visibility/focus events share one pending timer and
  // never seek while paused, buffering, or recovering.
  function requestForegroundResync() {
    if (document.visibilityState !== 'visible') return;
    if (!state.playing || audio.paused) return;

    state.foregroundPending = true;
    scheduleForegroundResync(0);
  }

  function flushForegroundResync() {
    if (!state.foregroundPending) return;
    if (state.foregroundResyncTimer) return;
    if (!canResync()) return;

    state.foregroundPending = false;
    resync();
  }

  /* --- Clock / volume / strip ------------------------------------------- */

  function updateClock() {
    const now = new Date();
    el.clock.textContent = now.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    el.clock.dateTime = now.toISOString();
    updateNowPlaying(false);
  }

  function startClock() {
    if (state.clockTimer) return;
    updateClock();
    state.clockTimer = setInterval(updateClock, 1000);
  }

  function updateVolumeUI(value) {
    const percent = Math.round(value * 100);
    el.volume.style.setProperty('--volume', `${percent}%`);
    el.volume.setAttribute('aria-valuetext', `${percent}%`);
  }

  function setupVolume() {
    const stored = readStoredNumber(STORAGE_VOLUME);
    const initial = stored === null ? DEFAULT_VOLUME : Math.min(1, Math.max(0, stored));

    audio.volume = initial;
    el.volume.value = String(initial);
    updateVolumeUI(initial);

    el.volume.addEventListener('input', () => {
      const value = Number(el.volume.value);
      audio.volume = value;
      updateVolumeUI(value);
      writeStorage(STORAGE_VOLUME, String(value));
    });
  }

  function buildStationStrip() {
    state.stripButtons = state.stations.map((station, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'station-chip';
      button.setAttribute('aria-label', `Tune in to ${station.name}`);
      button.setAttribute('aria-current', 'false');

      const art = document.createElement('img');
      art.className = 'station-chip__art';
      art.src = encodeURI(station.cover);
      art.alt = '';
      art.loading = 'lazy';
      art.width = 88;
      art.height = 88;

      const label = document.createElement('span');
      label.className = 'station-chip__name';
      label.textContent = station.name;

      button.append(art, label);
      button.addEventListener('click', () => {
        state.hasInteracted = true;
        primeAudioContext();
        const autoplay = !audio.paused || state.playing || state.pendingGesture;
        tuneIn(index, { autoplay, burst: true });
      });

      el.strip.appendChild(button);
      return button;
    });
  }

  function wireEvents() {
    el.playPause.addEventListener('click', () => {
      state.hasInteracted = true;
      primeAudioContext();
      togglePlay();
    });
    el.prev.addEventListener('click', () => {
      state.hasInteracted = true;
      primeAudioContext();
      step(-1, { burst: true });
    });
    el.next.addEventListener('click', () => {
      state.hasInteracted = true;
      primeAudioContext();
      step(1, { burst: true });
    });

    el.retry.addEventListener('click', () => {
      state.hasInteracted = true;
      state.retryCount = 0;
      clearRetryTimer();
      clearStallTimer();
      hidePlaybackError();
      primeAudioContext();
      tuneIn(state.index, { autoplay: true, burst: false });
    });

    audio.addEventListener('timeupdate', () => {
      state.buffering = false;
      renderLivePos();
    });
    audio.addEventListener('play', () => {
      state.playing = true;
      renderPlaying();
    });
    audio.addEventListener('pause', () => {
      state.playing = false;
      state.buffering = false;
      clearStallTimer();
      renderPlaying();
    });
    audio.addEventListener('playing', () => {
      state.retryCount = 0;
      state.buffering = false;
      clearRetryTimer();
      clearStallTimer();
      hidePlaybackError();
      state.playing = true;
      renderPlaying();
      updateMediaPositionState(true);
      flushForegroundResync();
    });
    audio.addEventListener('canplay', () => {
      state.buffering = false;
      clearStallTimer();
      flushForegroundResync();
    });
    audio.addEventListener('waiting', () => {
      state.buffering = true;
      armStallTimer();
    });
    audio.addEventListener('stalled', () => {
      state.buffering = true;
      armStallTimer();
    });
    audio.addEventListener('error', () => {
      if (!audio.error) return;
      state.buffering = false;
      const station = currentStation();
      setStatus(`Media error${station ? ` on ${station.name}` : ''}.`);
      state.playing = false;
      renderPlaying();
      handleMediaFailure('The station could not be loaded');
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        requestForegroundResync();
      } else {
        clearForegroundResync();
      }
    });
    window.addEventListener('pageshow', requestForegroundResync);
    window.addEventListener('focus', requestForegroundResync);
  }

  function validateStations(data) {
    const list = Array.isArray(data) ? data : data && data.stations;
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error('Manifest must contain a non-empty station array');
    }
    list.forEach((station) => {
      const ok =
        Number.isFinite(station.id) &&
        typeof station.name === 'string' &&
        typeof station.audio === 'string' &&
        typeof station.cover === 'string' &&
        Number.isFinite(station.duration) &&
        station.duration > 0 &&
        Number.isFinite(station.offset);
      if (!ok) throw new Error(`Invalid station record: ${JSON.stringify(station)}`);
    });
    return list;
  }

  async function init() {
    try {
      const response = await fetch('./stations.json', { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      state.stations = validateStations(data);

      try {
        const tracklistResponse = await fetch('./tracklists.json', { cache: 'no-store' });
        if (tracklistResponse.ok) {
          state.tracklists = validateTracklists(await tracklistResponse.json());
        }
      } catch (err) {
        state.tracklists = {};
      }

      buildStationStrip();
      wireEvents();
      setupVolume();
      setupMediaSession();
      startClock();
      startResync();
      renderPlaying();

      const storedStation = readStoredNumber(STORAGE_STATION);
      let initialIndex = 0;
      if (storedStation !== null) {
        const found = state.stations.findIndex((s) => s.id === storedStation);
        if (found >= 0) initialIndex = found;
      }

      await tuneIn(initialIndex, { autoplay: true, burst: false });
    } catch (err) {
      setStatus(`Could not load stations.json: ${err.message}`);
      el.name.textContent = 'Offline';
      el.livePos.textContent = '--:-- / --:--';
      document.body.classList.remove('is-playing');
    }
  }

  window.addEventListener('pagehide', stopStaticBurst);

  init();
})();
