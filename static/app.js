(() => {
  "use strict";

  // ==================== 音频引擎（6首 BGM + 德州专属拟真音效） ====================
  const BGM_TRACKS = [
    { id: "dealer", title: "Dealer's Choice", url: "/bgm/Dealer_s_Choice.mp3", tailTrimSec: 2.7, gainTrim: 1.0 },
    { id: "midnight", title: "Midnight Menu", url: "/bgm/Midnight_Menu.mp3", tailTrimSec: 2.7, gainTrim: 1.084 },
    { id: "shuffle", title: "The Dealer's Shuffle", url: "/bgm/The_Dealer_s_Shuffle.mp3", tailTrimSec: 2.7, gainTrim: 1.023 },
    { id: "velvet", title: "Ace of Velvet", url: "/bgm/Ace_of_Velvet.mp3", tailTrimSec: 2.7, gainTrim: 1.072 },
    { id: "coffee", title: "Coffee and Controllers", url: "/bgm/Coffee_and_Controllers.mp3", tailTrimSec: 2.6, gainTrim: 1.072 },
    { id: "steady", title: "The Steady Hand", url: "/bgm/The_Steady_Hand.mp3", tailTrimSec: 2.7, gainTrim: 1.072 },
  ];

  function readPref(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch {
      return fallback;
    }
  }
  function writePref(key, val) {
    try { localStorage.setItem(key, String(val)); } catch {}
  }
  function clamp01(v) { return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0)); }

  class SoundFX {
    constructor() {
      this.ctx = null;
      this.masterLimiter = null;
      this.masterGain = null;
      this.sfxGain = null;
      this.bgmGain = null;
      this.bgmDuckGain = null;
      this.bgmRoutedViaWebAudio = false;
      this.noiseCache = new Map();

      this.bgmEnabled = readPref("dz_bgm_enabled", "1") !== "0";
      this.sfxEnabled = readPref("dz_sfx_enabled", "1") !== "0";
      this.bgmVolume = Math.max(0, Math.min(100, Number(readPref("dz_bgm_vol", "55")) || 0));
      this.sfxVolume = Math.max(0, Math.min(100, Number(readPref("dz_sfx_vol", "100")) || 0));
      const savedChoice = readPref("dz_bgm_choice", "shuffle");
      const validIdx = /^\d+$/.test(savedChoice) && Number(savedChoice) < BGM_TRACKS.length;
      this.bgmChoice = (savedChoice === "shuffle" || validIdx) ? savedChoice : "shuffle";
      this.playMode = this.bgmChoice === "shuffle" ? "shuffle" : "single";
      this.trackIndex = this.bgmChoice === "shuffle"
        ? Math.floor(Math.random() * BGM_TRACKS.length)
        : Number(this.bgmChoice);

      this.userUnlocked = false;
      this.userPaused = false;
      this.isAdvancing = false;
      this.duckHoldTimer = null;
      this.onStateChange = null;

      this.bgmEl = new Audio();
      this.bgmEl.preload = "metadata";
      this.bgmEl.loop = false;
      this.bgmEl.src = BGM_TRACKS[this.trackIndex].url;
      this.bgmEl.volume = this._computeBgmTargetGain();
      this._bindBgmEvents();
    }

    _computeBgmTargetGain() {
      if (!this.bgmEnabled || this.bgmVolume <= 0) return 0;
      const track = BGM_TRACKS[this.trackIndex] || BGM_TRACKS[0];
      return Math.pow(clamp01(this.bgmVolume / 100), 1.8) * 0.5 * (track.gainTrim || 1.0);
    }

    _computeSfxTargetGain() {
      if (!this.sfxEnabled || this.sfxVolume <= 0) return 0;
      return Math.pow(clamp01(this.sfxVolume / 100), 1.4) * 1.12;
    }

    _notify() {
      if (typeof this.onStateChange === "function") this.onStateChange();
    }

    _bindBgmEvents() {
      this.bgmEl.addEventListener("play", () => this._notify());
      this.bgmEl.addEventListener("pause", () => this._notify());
      this.bgmEl.addEventListener("timeupdate", () => {
        const track = BGM_TRACKS[this.trackIndex];
        const dur = this.bgmEl.duration;
        if (
          track && Number.isFinite(dur) && dur > 15 && !this.isAdvancing &&
          this.bgmEnabled && !this.userPaused && dur - this.bgmEl.currentTime <= (track.tailTrimSec || 2.5)
        ) {
          this.isAdvancing = true;
          this._autoAdvance();
        }
      });
      this.bgmEl.addEventListener("ended", () => {
        if (!this.isAdvancing) {
          this.isAdvancing = true;
          this._autoAdvance();
        }
      });
    }

    _pickNextIndex(dir = 1) {
      if (this.playMode === "shuffle" && BGM_TRACKS.length > 1) {
        let idx = this.trackIndex;
        while (idx === this.trackIndex) idx = Math.floor(Math.random() * BGM_TRACKS.length);
        return idx;
      }
      return (this.trackIndex + dir + BGM_TRACKS.length) % BGM_TRACKS.length;
    }

    _autoAdvance() {
      if (!this.bgmEnabled || this.userPaused) { this.isAdvancing = false; return; }
      if (this.playMode === "single") {
        this.bgmEl.currentTime = 0;
        this.bgmEl.play().catch(() => {});
        this._fadeBgmTo(this._computeBgmTargetGain(), 0.7);
        setTimeout(() => { this.isAdvancing = false; }, 600);
        return;
      }
      this.selectTrack(this._pickNextIndex(1), true);
    }

    _createImpulse(ctx) {
      const len = Math.floor(ctx.sampleRate * 0.6);
      const buf = ctx.createBuffer(2, len, ctx.sampleRate);
      for (let ch = 0; ch < 2; ch++) {
        const d = buf.getChannelData(ch);
        let lp = 0;
        for (let i = 0; i < len; i++) {
          const t = i / len;
          const env = (t < 0.02 ? t / 0.02 : 1) * Math.pow(1 - t, 2.8);
          lp = lp * 0.72 + (Math.random() * 2 - 1) * env * 0.28;
          d[i] = lp * 0.85;
        }
      }
      return buf;
    }

    _ensureGraph() {
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        this.ctx = new AudioCtx();
        this.masterLimiter = this.ctx.createDynamicsCompressor();
        this.masterLimiter.threshold.value = -2;
        this.masterLimiter.ratio.value = 12;
        this.masterGain = this.ctx.createGain();
        this.masterGain.gain.value = 1;
        this.masterLimiter.connect(this.masterGain);
        this.masterGain.connect(this.ctx.destination);

        this.sfxGain = this.ctx.createGain();
        this.sfxGain.gain.value = this._computeSfxTargetGain();
        const conv = this.ctx.createConvolver();
        conv.buffer = this._createImpulse(this.ctx);
        const wet = this.ctx.createGain();
        wet.gain.value = 0.16;
        const dry = this.ctx.createGain();
        dry.gain.value = 0.92;
        const comp = this.ctx.createDynamicsCompressor();
        comp.threshold.value = -14;
        comp.ratio.value = 4;
        this.sfxGain.connect(dry);
        this.sfxGain.connect(conv);
        conv.connect(wet);
        dry.connect(comp);
        wet.connect(comp);
        comp.connect(this.masterLimiter);

        this.bgmGain = this.ctx.createGain();
        this.bgmGain.gain.value = 0;
        this.bgmDuckGain = this.ctx.createGain();
        this.bgmDuckGain.gain.value = 1;
        const eq = this.ctx.createBiquadFilter();
        eq.type = "peaking";
        eq.frequency.value = 2400;
        eq.Q.value = 0.85;
        eq.gain.value = -2.4;
        this.bgmGain.connect(this.bgmDuckGain);
        this.bgmDuckGain.connect(eq);
        eq.connect(this.masterLimiter);

        try {
          const src = this.ctx.createMediaElementSource(this.bgmEl);
          src.connect(this.bgmGain);
          this.bgmEl.volume = 1;
          this.bgmRoutedViaWebAudio = true;
        } catch {
          this.bgmRoutedViaWebAudio = false;
          this.bgmEl.volume = this._computeBgmTargetGain();
        }
      }
      if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
      return this.ctx;
    }

    _ctx() { return this.sfxEnabled ? this._ensureGraph() : null; }

    _fadeBgmTo(target, fadeSec = 0.45) {
      if (this.bgmRoutedViaWebAudio && this.ctx && this.bgmGain) {
        const now = this.ctx.currentTime;
        this.bgmGain.gain.cancelScheduledValues(now);
        this.bgmGain.gain.setValueAtTime(this.bgmGain.gain.value, now);
        this.bgmGain.gain.linearRampToValueAtTime(Math.max(0, target), now + Math.max(0.02, fadeSec));
      } else {
        this.bgmEl.volume = clamp01(target);
      }
    }

    duckBgm(ratio = 0.48, holdMs = 900, releaseMs = 1100) {
      if (!this.bgmEnabled || this.bgmEl.paused) return;
      if (this.duckHoldTimer) clearTimeout(this.duckHoldTimer);
      if (this.bgmRoutedViaWebAudio && this.ctx && this.bgmDuckGain) {
        const now = this.ctx.currentTime;
        this.bgmDuckGain.gain.cancelScheduledValues(now);
        this.bgmDuckGain.gain.setValueAtTime(this.bgmDuckGain.gain.value, now);
        this.bgmDuckGain.gain.linearRampToValueAtTime(clamp01(ratio), now + 0.1);
      }
      this.duckHoldTimer = setTimeout(() => {
        this.duckHoldTimer = null;
        if (this.bgmRoutedViaWebAudio && this.ctx && this.bgmDuckGain) {
          const now = this.ctx.currentTime;
          this.bgmDuckGain.gain.cancelScheduledValues(now);
          this.bgmDuckGain.gain.setValueAtTime(this.bgmDuckGain.gain.value, now);
          this.bgmDuckGain.gain.linearRampToValueAtTime(1.0, now + releaseMs / 1000);
        }
      }, holdMs);
    }

    unlockAndAutoStart(isInit = false) {
      if (!this.bgmEnabled || this.userPaused) return Promise.resolve(false);
      if (!isInit) this.userUnlocked = true;
      this._ensureGraph();
      const target = this._computeBgmTargetGain();
      if (this.bgmRoutedViaWebAudio && this.bgmGain && this.ctx) {
        this.bgmGain.gain.setValueAtTime(0.0001, this.ctx.currentTime);
      }
      return this.bgmEl.play().then(() => {
        this.userUnlocked = true;
        this._fadeBgmTo(target, 0.9);
        this._notify();
        return true;
      }).catch(() => { this._notify(); return false; });
    }

    startBgm(fadeSec = 0.85) {
      if (!this.bgmEnabled) return;
      this.userUnlocked = true;
      this.userPaused = false;
      this._ensureGraph();
      const target = this._computeBgmTargetGain();
      if (this.bgmRoutedViaWebAudio && this.bgmGain && this.ctx) {
        this.bgmGain.gain.setValueAtTime(0.0001, this.ctx.currentTime);
      }
      this.bgmEl.play().then(() => { this._fadeBgmTo(target, fadeSec); this._notify(); }).catch(() => this._notify());
    }

    setBgmEnabled(on) {
      this.bgmEnabled = Boolean(on);
      writePref("dz_bgm_enabled", this.bgmEnabled ? "1" : "0");
      if (this.bgmEnabled) { this.userPaused = false; this.startBgm(0.6); }
      else {
        this._fadeBgmTo(0, 0.25);
        setTimeout(() => { if (!this.bgmEnabled) { this.bgmEl.pause(); this._notify(); } }, 260);
      }
      this._notify();
    }

    setSfxEnabled(on) {
      this.sfxEnabled = Boolean(on);
      writePref("dz_sfx_enabled", this.sfxEnabled ? "1" : "0");
      if (this.sfxGain && this.ctx) {
        const now = this.ctx.currentTime;
        this.sfxGain.gain.cancelScheduledValues(now);
        this.sfxGain.gain.setValueAtTime(this._computeSfxTargetGain(), now);
      }
      this._notify();
    }

    setBgmVolume(pct) {
      this.bgmVolume = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
      writePref("dz_bgm_vol", this.bgmVolume);
      this._fadeBgmTo(this._computeBgmTargetGain(), 0.08);
      this._notify();
    }

    setSfxVolume(pct) {
      this.sfxVolume = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
      writePref("dz_sfx_vol", this.sfxVolume);
      if (this.sfxGain && this.ctx) {
        this.sfxGain.gain.setValueAtTime(this._computeSfxTargetGain(), this.ctx.currentTime);
      }
      this._notify();
    }

    selectTrack(index, autoPlay = true) {
      const next = (index + BGM_TRACKS.length) % BGM_TRACKS.length;
      const changed = next !== this.trackIndex;
      this.trackIndex = next;
      const track = BGM_TRACKS[next];
      const swap = () => {
        if (changed || !this.bgmEl.src.endsWith(track.url)) {
          this.bgmEl.src = track.url;
          this.bgmEl.load();
        } else {
          this.bgmEl.currentTime = 0;
        }
        this.isAdvancing = false;
        if (autoPlay && this.bgmEnabled && !this.userPaused) this.startBgm(0.85);
        else this._notify();
      };
      if (!this.bgmEl.paused && changed) {
        this._fadeBgmTo(0, 0.35);
        setTimeout(swap, 360);
      } else {
        swap();
      }
    }

    _connect(node, pan = 0) {
      if (!this.ctx || !this.sfxGain) return;
      if (pan !== 0 && typeof this.ctx.createStereoPanner === "function") {
        const p = this.ctx.createStereoPanner();
        p.pan.value = Math.max(-1, Math.min(1, pan));
        node.connect(p);
        p.connect(this.sfxGain);
      } else {
        node.connect(this.sfxGain);
      }
    }

    _noise(kind = "white", dur = 0.25) {
      const key = `${kind}_${Math.round(dur * 1000)}`;
      if (this.noiseCache.has(key)) return this.noiseCache.get(key);
      const len = Math.max(64, Math.floor(this.ctx.sampleRate * dur));
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const d = buf.getChannelData(0);
      if (kind === "pink") {
        let b0 = 0, b1 = 0, b2 = 0;
        for (let i = 0; i < len; i++) {
          const w = Math.random() * 2 - 1;
          b0 = 0.997 * b0 + w * 0.029;
          b1 = 0.985 * b1 + w * 0.032;
          b2 = 0.95 * b2 + w * 0.048;
          d[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + w * 0.18) * 1.4));
        }
      } else {
        for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      }
      this.noiseCache.set(key, buf);
      return buf;
    }

    _tone({ freq, endFreq = null, dur = 0.14, type = "triangle", gain = 0.12, delay = 0, attack = 0.008, filterFreq = null, pan = 0 }) {
      const ctx = this._ctx();
      if (!ctx) return;
      const now = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(20, freq), now);
      if (endFreq !== null) osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + dur);
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, now);
      env.gain.linearRampToValueAtTime(Math.max(0.0005, gain), now + Math.min(attack, dur * 0.4));
      env.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      let out = osc;
      if (filterFreq) {
        const f = ctx.createBiquadFilter();
        f.type = "lowpass";
        f.frequency.value = filterFreq;
        osc.connect(f);
        out = f;
      }
      out.connect(env);
      this._connect(env, pan);
      osc.start(now);
      osc.stop(now + dur + 0.02);
    }

    _playNoise({ dur = 0.1, kind = "white", startFreq = 2000, endFreq = null, Q = 1.4, gain = 0.08, delay = 0, pan = 0 }) {
      const ctx = this._ctx();
      if (!ctx) return;
      const now = ctx.currentTime + delay;
      const src = ctx.createBufferSource();
      src.buffer = this._noise(kind, Math.max(0.08, Math.min(1.0, dur)));
      const filt = ctx.createBiquadFilter();
      filt.type = "bandpass";
      filt.Q.value = Q;
      filt.frequency.setValueAtTime(startFreq, now);
      if (endFreq !== null) filt.frequency.exponentialRampToValueAtTime(Math.max(60, endFreq), now + dur);
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, now);
      env.gain.linearRampToValueAtTime(gain, now + 0.006);
      env.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      src.connect(filt);
      filt.connect(env);
      this._connect(env, pan);
      src.start(now);
      src.stop(now + dur + 0.02);
    }

    _chip(pitch = 2400, gain = 0.11, delay = 0, pan = 0) {
      const f = pitch * (0.96 + Math.random() * 0.08);
      this._tone({ freq: f, dur: 0.05, type: "sine", gain: gain * 0.72, delay, attack: 0.002, pan });
      this._tone({ freq: f * 1.58, dur: 0.034, type: "sine", gain: gain * 0.4, delay, attack: 0.002, pan });
      this._tone({ freq: 380, endFreq: 210, dur: 0.04, type: "triangle", gain: gain * 0.34, delay, attack: 0.002, pan });
    }

    _bell(freq, dur = 0.34, gain = 0.11, delay = 0, pan = 0) {
      this._tone({ freq, dur, type: "sine", gain, delay, attack: 0.008, pan });
      this._tone({ freq: freq * 2, dur: dur * 0.6, type: "sine", gain: gain * 0.25, delay, attack: 0.006, pan });
    }

    _brass(freqs, dur = 0.34, gain = 0.072, delay = 0) {
      freqs.forEach((f, i) => {
        this._tone({ freq: f, dur, type: "sawtooth", gain, delay, attack: 0.018, filterFreq: 2400, pan: freqs.length > 1 ? (i / (freqs.length - 1)) * 0.6 - 0.3 : 0 });
      });
    }

    _boom(start = 140, end = 48, dur = 0.26, gain = 0.25, delay = 0) {
      this._tone({ freq: start, endFreq: end, dur, type: "sine", gain, delay, attack: 0.005 });
    }

    uiClick() { this._tone({ freq: 620, endFreq: 420, dur: 0.036, type: "triangle", gain: 0.05, attack: 0.002 }); }
    error() { this._tone({ freq: 240, endFreq: 185, dur: 0.1, type: "sawtooth", gain: 0.055, filterFreq: 760 }); }
    deal() {
      for (let i = 0; i < 3; i++) this._playNoise({ dur: 0.025, startFreq: 2200 + i * 240, gain: 0.09, delay: i * 0.03 });
      this._playNoise({ dur: 0.11, kind: "pink", startFreq: 1800, endFreq: 3200, gain: 0.14, delay: 0.12, pan: -0.25 });
      this._playNoise({ dur: 0.11, kind: "pink", startFreq: 1950, endFreq: 3400, gain: 0.14, delay: 0.24, pan: 0.25 });
      this._chip(2100, 0.08, 0.36);
    }
    // 德州专属：双叩桌面「过牌 Check」木质闷响
    check() {
      this._tone({ freq: 240, endFreq: 115, dur: 0.065, type: "triangle", gain: 0.22, delay: 0, attack: 0.003 });
      this._playNoise({ dur: 0.03, startFreq: 1100, Q: 2.0, gain: 0.11, delay: 0 });
      this._tone({ freq: 265, endFreq: 120, dur: 0.07, type: "triangle", gain: 0.20, delay: 0.11, attack: 0.003 });
      this._playNoise({ dur: 0.03, startFreq: 1250, Q: 2.0, gain: 0.10, delay: 0.11 });
    }
    call() {
      this._chip(2250, 0.13, 0, -0.14);
      this._chip(2680, 0.13, 0.055, 0.08);
      this._chip(2420, 0.1, 0.12, 0.18);
    }
    bet() {
      this._boom(145, 58, 0.18, 0.2, 0);
      this._chip(2200, 0.13, 0.01, -0.22);
      this._chip(2650, 0.14, 0.05, 0.2);
      this._chip(2980, 0.11, 0.095, -0.05);
      this._brass([293.66, 440.0], 0.18, 0.06, 0.08);
    }
    raise() {
      this._boom(145, 52, 0.22, 0.24, 0);
      this._chip(2200, 0.14, 0.01, -0.25);
      this._chip(2680, 0.14, 0.055, 0.22);
      this._chip(3100, 0.12, 0.1, -0.05);
      this._brass([293.66, 440.0], 0.13, 0.068, 0.05);
      this._brass([392.0, 587.33, 880.0], 0.34, 0.072, 0.16);
    }
    allIn() {
      this.duckBgm(0.42, 1250, 1200);
      this._boom(125, 38, 0.38, 0.32, 0);
      this._boom(155, 44, 0.3, 0.22, 0.26);
      for (let i = 0; i < 9; i++) this._chip(2100 + i * 115, 0.1, 0.04 + i * 0.045, -0.65 + (i / 8) * 1.3);
      this._brass([220, 293.66, 440], 0.28, 0.075, 0.16);
      this._brass([261.63, 349.23, 523.25, 659.25], 0.72, 0.08, 0.38);
      this._bell(1046.5, 0.65, 0.09, 0.42, -0.2);
      this._bell(1318.5, 0.72, 0.085, 0.48, 0.2);
    }
    fold() {
      this._playNoise({ dur: 0.17, kind: "pink", startFreq: 2100, endFreq: 680, gain: 0.13, delay: 0, pan: -0.1 });
      this._tone({ freq: 330, endFreq: 220, dur: 0.22, type: "triangle", gain: 0.09, delay: 0.04, filterFreq: 1100 });
    }
    flipBoard(count = 1) {
      for (let i = 0; i < count; i++) {
        this._playNoise({ dur: 0.06, startFreq: 2000 + i * 320, endFreq: 3800 + i * 320, gain: 0.14, delay: i * 0.12, pan: (i - 1) * 0.22 });
        this._bell(440 + i * 85, 0.18, 0.075, i * 0.12 + 0.02, (i - 1) * 0.2);
      }
    }
    yourTurn() {
      this._bell(523.25, 0.28, 0.12, 0, -0.15);
      this._bell(659.25, 0.3, 0.12, 0.09, 0.05);
      this._bell(783.99, 0.42, 0.13, 0.18, 0.2);
    }
    countdownTick(sec) {
      const f = sec <= 1 ? 1180 : (sec === 2 ? 980 : 820);
      this._tone({ freq: f, dur: 0.07, type: "triangle", gain: sec <= 1 ? 0.15 : 0.12 });
    }
    sweepWin() {
      this.duckBgm(0.45, 1500, 1100);
      for (let i = 0; i < 10; i++) this._chip(2000 + i * 120, 0.1, i * 0.042, -0.6 + (i / 9) * 1.2);
      [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => this._bell(f, 0.34, 0.115, 0.22 + i * 0.08, (i - 1.5) * 0.16));
      this._brass([349.23, 440, 523.25, 659.25], 0.8, 0.068, 0.56);
    }
    bigHandFanfare(level) {
      const tier = Math.min(10, Math.max(5, Number(level) || 5));
      this.duckBgm(tier >= 8 ? 0.36 : 0.46, tier >= 9 ? 2200 : 1400, 1200);
      if (tier >= 9) this._boom(115, 36, 0.48, 0.32, 0);
      const notes = tier >= 9
        ? [523.25, 659.25, 783.99, 1046.5, 1318.5, 1567.98, 2093.0]
        : [523.25, 659.25, 783.99, 1046.5, 1318.5];
      notes.forEach((f, i) => this._bell(f, 0.48, 0.12, 0.06 + i * 0.07, (i - 2.5) * 0.18));
      this._brass([261.63, 392.0, 523.25, 659.25], 0.9, 0.075, 0.36);
    }
    chatNotify() { this._bell(784, 0.16, 0.07, 0); this._bell(1046.5, 0.22, 0.07, 0.06); }
    readyToggle(on) {
      if (on) { this._bell(587.33, 0.18, 0.09, 0); this._bell(880, 0.24, 0.095, 0.065); }
      else { this._bell(659.25, 0.14, 0.075, 0); this._bell(493.88, 0.18, 0.07, 0.055); }
    }
    grantChips() { for (let i = 0; i < 7; i++) this._chip(2200 + i * 110, 0.09, i * 0.045, -0.45 + (i / 6) * 0.9); this._bell(987.77, 0.34, 0.09, 0.2); }
    loanRequest() { this._bell(698.46, 0.25, 0.1, 0); this._bell(1046.5, 0.32, 0.095, 0.12); }
    loanAccept() { this._chip(2400, 0.1, 0, -0.15); this._chip(2850, 0.1, 0.07, 0.15); this._bell(1174.66, 0.34, 0.09, 0.12); }
    loanReject() { this._tone({ freq: 290, endFreq: 210, dur: 0.15, type: "triangle", gain: 0.08 }); }
  }

  const sfx = new SoundFX();

  // ==================== 状态与 DOM ====================
  const state = {
    ws: null,
    connected: false,
    roomCode: sessionStorage.getItem("dz_room_code") || "",
    playerId: sessionStorage.getItem("dz_player_id") || "",
    playerName: localStorage.getItem("dz_player_name") || "",
    room: null,
    lastHandNumber: 0,
    lastActionId: null,
    lastStreetId: null,
    lastChatId: null,
    lastResultHand: null,
    lastBoardCount: 0,
    wasMyTurn: false,
    plaqueTimer: null,
    tableChipCount: 0,
    tableChipsHand: 0,
    turnDeadlineMs: null,
    turnTimerInterval: null,
    autoNextDeadlineMs: null,
    autoNextInterval: null,
    lastPauseReqId: null,
    lastTickSec: null,
    lastGrantCount: null,
    lastLedgerEventId: null,
    lastNotifiedLoanId: null,
    selectedLenderId: null,
    activeIncomingLoanId: null,
    repayDraft: null,
    popoverMode: "",
  };

  const $ = (id) => document.getElementById(id);
  const els = {
    toastContainer: $("toast-container"),
    chipFxLayer: $("chip-fx-layer"),
    fxLayer: $("fx-layer"),
    screenVignette: $("screen-vignette"),
    actionCalloutLayer: $("action-callout-layer"),
    lobbyView: $("lobby-view"),
    tableView: $("table-view"),
    feltTable: $("felt-table"),
    nicknameInput: $("nickname-input"),
    btnRandomName: $("btn-random-name"),
    roomCodeInput: $("room-code-input"),
    btnToggleAdvanced: $("btn-toggle-advanced"),
    advChevron: $("adv-chevron"),
    lobbyAdvancedSettings: $("lobby-advanced-settings"),
    cfgBlinds: $("cfg-blinds"),
    cfgAnte: $("cfg-ante"),
    cfgChips: $("cfg-chips"),
    cfgMaxPlayers: $("cfg-max-players"),
    cfgTurnTimeout: $("cfg-turn-timeout"),
    cfgAutoNext: $("cfg-auto-next"),
    cfgAiSpeed: $("cfg-ai-speed"),
    btnCreateRoom: $("btn-create-room"),
    btnJoinRoom: $("btn-join-room"),
    btnLobbyRules: $("btn-lobby-rules"),
    connBadge: $("conn-badge"),

    displayRoomCode: $("display-room-code"),
    btnCopyCode: $("btn-copy-code"),
    btnCopyLink: $("btn-copy-link"),
    inGameAiSpeed: $("in-game-ai-speed"),
    btnLedger: $("btn-ledger"),
    btnEditRules: $("btn-edit-rules"),
    btnAutoPlay: $("btn-auto-play"),
    btnAutoPlayLabel: $("btn-auto-play-label"),
    btnBossKey: $("btn-boss-key"),
    btnToggleLog: $("btn-toggle-log"),
    btnCloseSide: $("btn-close-side"),
    btnSound: $("btn-sound"),
    btnSoundLabel: $("btn-sound-label"),
    btnLobbyAudio: $("btn-lobby-audio"),
    lobbyAudioLabel: $("lobby-audio-label"),
    btnRules: $("btn-rules"),
    btnLeave: $("btn-leave"),
    btnMobileMore: $("btn-mobile-more"),
    mobileMoreMenu: $("mobile-more-menu"),
    mBtnCopyLink: $("m-btn-copy-link"),
    mBtnLedger: $("m-btn-ledger"),
    mBtnEditRules: $("m-btn-edit-rules"),
    mBtnAutoPlay: $("m-btn-auto-play"),
    mBtnAutoPlayLabel: $("m-btn-auto-play-label"),
    mBtnBossKey: $("m-btn-boss-key"),
    mAiSpeed: $("m-ai-speed"),
    mBtnSound: $("m-btn-sound"),
    mBtnSoundLabel: $("m-btn-sound-label"),
    mBtnRules: $("m-btn-rules"),
    mBtnLeave: $("m-btn-leave"),

    audioModal: $("audio-modal"),
    btnCloseAudio: $("btn-close-audio"),
    btnBgmToggle: $("btn-bgm-toggle"),
    bgmTrackSelect: $("bgm-track-select"),
    bgmVolumeSlider: $("bgm-volume-slider"),
    bgmVolumeVal: $("bgm-volume-val"),
    btnSfxToggle: $("btn-sfx-toggle"),
    sfxVolumeSlider: $("sfx-volume-slider"),
    sfxVolumeVal: $("sfx-volume-val"),

    opponentsLayer: $("opponents-layer"),
    streetBadge: $("street-badge"),
    communityCards: $("community-cards"),
    tableChipsArena: $("table-chips-arena"),
    tableBottomHud: $("table-bottom-hud"),
    potDisplay: $("pot-display"),
    potAmount: $("pot-amount"),
    sidePotsBar: $("side-pots-bar"),
    handNumDisplay: $("hand-num-display"),
    blindsDisplay: $("blinds-display"),
    anteMeta: $("ante-meta"),
    anteDisplay: $("ante-display"),
    currentBetDisplay: $("current-bet-display"),
    yourTurnPill: $("your-turn-pill"),
    resultBanner: $("result-banner"),
    tableCenterHint: $("table-center-hint"),

    mySeatArea: $("my-seat-area"),
    myInfoRow: $("my-info-row"),
    myChatSlot: $("my-chat-slot"),
    myReadyBadge: $("my-ready-badge"),
    myRoundBubble: $("my-round-bubble"),
    myPosBadge: $("my-pos-badge"),
    myHostBadge: $("my-host-badge"),
    myAutoBadge: $("my-auto-badge"),
    myName: $("my-name"),
    myCardState: $("my-card-state"),
    myChips: $("my-chips"),
    myStreetBetPill: $("my-street-bet-pill"),
    myBetTotal: $("my-bet-total"),
    myCards: $("my-cards"),
    myHandBadge: $("my-hand-badge"),

    dockLobby: $("dock-lobby"),
    dockPlaying: $("dock-playing"),
    btnStartHand: $("btn-start-hand"),
    btnPauseAuto: $("btn-pause-auto"),
    btnRequestPause: $("btn-request-pause"),
    btnShowCards: $("btn-show-cards"),
    btnReady: $("btn-ready"),
    btnAddBot: $("btn-add-bot"),
    btnGrantChips: $("btn-grant-chips"),
    btnBorrowChips: $("btn-borrow-chips"),
    btnShowLastReveal: $("btn-show-last-reveal"),
    waitingHint: $("waiting-hint"),

    btnFold: $("btn-fold"),
    btnCheckCall: $("btn-check-call"),
    btnRaise: $("btn-raise"),
    btnAllIn: $("btn-allin"),

    popoverPanel: $("popover-panel"),
    popoverTitle: $("popover-title"),
    popoverBody: $("popover-body"),
    popoverClose: $("popover-close"),

    sidePanel: $("side-panel"),
    logList: $("log-list"),
    chatForm: $("chat-form"),
    chatInput: $("chat-input"),

    showdownModal: $("showdown-modal"),
    showdownTitle: $("showdown-title"),
    showdownSubtitle: $("showdown-subtitle"),
    showdownBoard: $("showdown-board"),
    showdownSidePots: $("showdown-side-pots"),
    showdownList: $("showdown-list"),
    btnShowdownReveal: $("btn-showdown-reveal"),
    btnShowdownNext: $("btn-showdown-next"),
    btnCloseShowdown: $("btn-close-showdown"),

    infoModal: $("info-modal"),
    infoModalTitle: $("info-modal-title"),
    infoModalBody: $("info-modal-body"),
    btnCloseInfo: $("btn-close-info"),

    leaveModal: $("leave-modal"),
    leaveModalMsg: $("leave-modal-msg"),
    btnCancelLeave: $("btn-cancel-leave"),
    btnCancelLeaveX: $("btn-cancel-leave-x"),
    btnConfirmLeave: $("btn-confirm-leave"),

    ledgerModal: $("ledger-modal"),
    btnCloseLedger: $("btn-close-ledger"),
    ledgerSummary: $("ledger-summary"),
    ledgerTableBody: $("ledger-table-body"),
    ledgerIousSection: $("ledger-ious-section"),
    ledgerIousList: $("ledger-ious-list"),
    ledgerEventsSection: $("ledger-events-section"),
    ledgerEventsList: $("ledger-events-list"),

    roomRulesModal: $("room-rules-modal"),
    btnCloseRoomRules: $("btn-close-room-rules"),
    btnCancelRoomRules: $("btn-cancel-room-rules"),
    btnSaveRoomRules: $("btn-save-room-rules"),
    editSb: $("edit-sb"),
    editBb: $("edit-bb"),
    editAnte: $("edit-ante"),
    editMaxPlayers: $("edit-max-players"),
    editTurnTimeout: $("edit-turn-timeout"),
    editAutoNext: $("edit-auto-next"),
    editAiSpeed: $("edit-ai-speed"),

    bossOverlay: $("boss-overlay"),
    bossSheetBody: $("boss-sheet-body"),
    btnExitBoss: $("btn-exit-boss"),
    bossHostingHint: $("boss-hosting-hint"),

    grantModal: $("grant-modal"),
    btnCloseGrant: $("btn-close-grant"),
    grantAmountInput: $("grant-amount-input"),
    btnCancelGrant: $("btn-cancel-grant"),
    btnConfirmGrant: $("btn-confirm-grant"),

    loanModal: $("loan-modal"),
    btnCloseLoan: $("btn-close-loan"),
    loanLendersList: $("loan-lenders-list"),
    loanAmountInput: $("loan-amount-input"),
    btnCancelLoan: $("btn-cancel-loan"),
    btnConfirmLoan: $("btn-confirm-loan"),

    loanIncomingModal: $("loan-incoming-modal"),
    loanIncomingMsg: $("loan-incoming-msg"),
    btnRejectLoan: $("btn-reject-loan"),
    btnAcceptLoan: $("btn-accept-loan"),

    rulesModal: $("rules-modal"),
    btnCloseRules: $("btn-close-rules"),
  };

  // ==================== 自定义下拉框 ====================
  const customSelects = new Map();
  function closeAllCustomSelects(except = null) {
    document.querySelectorAll(".cs-wrap.open").forEach((w) => {
      if (w === except) return;
      w.classList.remove("open");
      const m = w.querySelector(".cs-menu");
      if (m) m.classList.add("hidden");
    });
  }
  function enhanceCustomSelect(sel, opts = {}) {
    if (!sel || customSelects.has(sel)) return;
    sel.classList.add("cs-native-hidden");
    if (opts.pills) {
      const wrap = document.createElement("div");
      wrap.className = "cs-pills";
      const btns = Array.from(sel.options).map((o) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "cs-pill-btn";
        b.textContent = o.textContent;
        b.dataset.value = o.value;
        b.addEventListener("click", (e) => {
          e.preventDefault(); e.stopPropagation();
          if (sel.disabled || sel.value === o.value) return;
          sel.value = o.value;
          sync();
          sel.dispatchEvent(new Event("change", { bubbles: true }));
        });
        wrap.appendChild(b);
        return b;
      });
      sel.insertAdjacentElement("afterend", wrap);
      function sync() { btns.forEach((b) => { b.classList.toggle("selected", b.dataset.value === sel.value); b.disabled = sel.disabled; }); }
      customSelects.set(sel, sync); sync(); return;
    }
    const wrap = document.createElement("div");
    wrap.className = "cs-wrap" + (opts.compact ? " cs-compact" : "") + (opts.alignRight ? " cs-align-right" : "");
    const trig = document.createElement("button");
    trig.type = "button"; trig.className = "cs-trigger";
    trig.innerHTML = `<span class="cs-value"></span><span class="cs-arrow">▾</span>`;
    const menu = document.createElement("div");
    menu.className = "cs-menu hidden";
    const items = Array.from(sel.options).map((o) => {
      const it = document.createElement("button");
      it.type = "button"; it.className = "cs-option"; it.dataset.value = o.value;
      it.innerHTML = `<span>${escapeHtml(o.textContent)}</span><span class="cs-check">✓</span>`;
      it.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        const changed = sel.value !== o.value;
        sel.value = o.value;
        wrap.classList.remove("open"); menu.classList.add("hidden");
        sync();
        if (changed) sel.dispatchEvent(new Event("change", { bubbles: true }));
      });
      menu.appendChild(it);
      return it;
    });
    trig.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      if (sel.disabled) return;
      const open = !wrap.classList.contains("open");
      closeAllCustomSelects(wrap);
      wrap.classList.toggle("open", open);
      menu.classList.toggle("hidden", !open);
    });
    wrap.appendChild(trig); wrap.appendChild(menu);
    sel.insertAdjacentElement("afterend", wrap);
    function sync() {
      const cur = sel.options[sel.selectedIndex] || sel.options[0];
      if (cur) trig.querySelector(".cs-value").textContent = cur.textContent;
      trig.disabled = sel.disabled;
      items.forEach((it) => it.classList.toggle("selected", it.dataset.value === sel.value));
    }
    customSelects.set(sel, sync); sync();
  }
  function syncCustomSelect(sel) { const fn = customSelects.get(sel); if (fn) fn(); }

  // ==================== 工具与特效 ====================
  function escapeHtml(str) {
    return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function showToast(msg, isError = false) {
    if (isError) sfx.error();
    const div = document.createElement("div");
    div.className = "toast" + (isError ? " error" : "");
    div.textContent = msg;
    els.toastContainer.appendChild(div);
    setTimeout(() => div.remove(), 2600);
  }
  function copyText(text, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => showToast(okMsg)).catch(() => fallbackCopy(text, okMsg));
    } else fallbackCopy(text, okMsg);
  }
  function fallbackCopy(text, okMsg) {
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); showToast(okMsg); } catch { showToast("复制失败：" + text, true); }
    ta.remove();
  }

  function findSeatElement(pid) {
    if (state.room && pid === state.room.me) return els.mySeatArea;
    return els.opponentsLayer.querySelector(`[data-player-id="${pid}"]`);
  }

  const DENOMS = [1000, 500, 200, 100, 50, 20, 10, 5];
  function splitAmountToChips(amount, maxTokens = 5) {
    const out = [];
    let rem = Math.max(0, Math.floor(amount));
    for (const d of DENOMS) {
      while (rem >= d && out.length < maxTokens) { out.push(d); rem -= d; }
    }
    if (!out.length && amount > 0) out.push(5);
    return out;
  }
  function createChipDom(denom, cls = "") {
    const el = document.createElement("div");
    el.className = `casino-chip chip-${denom} ${cls}`.trim();
    el.textContent = denom >= 1000 ? `${denom / 1000}k` : String(denom);
    return el;
  }
  function clearTableChips() {
    els.tableChipsArena.innerHTML = "";
    state.tableChipCount = 0;
    state.tableChipsHand = 0;
  }
  function addChipToPile(denom, coords = null) {
    if (els.tableChipsArena.children.length >= 34) els.tableChipsArena.firstElementChild.remove();
    const chip = createChipDom(denom, "table-chip-token");
    chip.style.left = `${coords ? coords.x : 18 + Math.random() * 64}%`;
    chip.style.top = `${coords ? coords.y : 22 + Math.random() * 56}%`;
    chip.style.setProperty("--rot", `${coords ? coords.rot : Math.round((Math.random() - 0.5) * 40)}deg`);
    els.tableChipsArena.appendChild(chip);
    state.tableChipCount += 1;
  }
  function tossChips(pid, amount, maxTokens = 4) {
    const denoms = splitAmountToChips(amount, maxTokens);
    const src = findSeatElement(pid);
    const dst = els.tableChipsArena.getBoundingClientRect();
    if (!src || !dst.width) { denoms.forEach((d) => addChipToPile(d)); return; }
    const sr = src.getBoundingClientRect();
    denoms.forEach((denom, i) => {
      const xPct = 18 + Math.random() * 64;
      const yPct = 22 + Math.random() * 56;
      const rot = Math.round((Math.random() - 0.5) * 40);
      const chip = createChipDom(denom, "flying-chip");
      chip.style.left = `${sr.left + sr.width / 2}px`;
      chip.style.top = `${sr.top + sr.height / 2}px`;
      els.chipFxLayer.appendChild(chip);
      setTimeout(() => {
        chip.style.left = `${dst.left + dst.width * (xPct / 100)}px`;
        chip.style.top = `${dst.top + dst.height * (yPct / 100)}px`;
        chip.style.transform = `translate(-50%, -50%) scale(1) rotate(${rot + 360}deg)`;
      }, 24 + i * 50);
      setTimeout(() => { addChipToPile(denom, { x: xPct, y: yPct, rot }); chip.remove(); }, 550 + i * 50);
    });
    els.potDisplay.classList.remove("pot-bump");
    void els.potDisplay.offsetWidth;
    els.potDisplay.classList.add("pot-bump");
  }
  function sweepChipsToWinners(winners) {
    if (!winners || !winners.length) return;
    const existing = Array.from(els.tableChipsArena.children);
    const ar = els.tableChipsArena.getBoundingClientRect();
    const list = existing.length
      ? existing.map((el) => { const r = el.getBoundingClientRect(); return { d: el.textContent.endsWith("k") ? 1000 : Number(el.textContent) || 10, x: r.left + r.width / 2, y: r.top + r.height / 2 }; })
      : splitAmountToChips(winners[0].won || 50, 10).map((d) => ({ d, x: ar.left + ar.width * (0.3 + Math.random() * 0.4), y: ar.top + ar.height * 0.5 }));
    clearTableChips();
    list.forEach((it, idx) => {
      const w = winners[idx % winners.length];
      const dst = findSeatElement(w.player_id);
      if (!dst) return;
      const dr = dst.getBoundingClientRect();
      const chip = createChipDom(it.d, "flying-chip sweep-win");
      chip.style.left = `${it.x}px`; chip.style.top = `${it.y}px`;
      els.chipFxLayer.appendChild(chip);
      setTimeout(() => {
        chip.style.left = `${dr.left + dr.width / 2}px`; chip.style.top = `${dr.top + dr.height / 2}px`;
        chip.style.opacity = "0.2";
      }, 30 + idx * 24);
      setTimeout(() => chip.remove(), 790 + idx * 24);
    });
    winners.forEach((w) => {
      const dst = findSeatElement(w.player_id);
      if (!dst) return;
      dst.classList.add("seat-win-glow");
      setTimeout(() => dst.classList.remove("seat-win-glow"), 1700);
      const r = dst.getBoundingClientRect();
      const f = document.createElement("div");
      f.className = "win-gain-float"; f.textContent = `+${w.won}`;
      f.style.left = `${r.left + r.width / 2}px`; f.style.top = `${r.top + 14}px`;
      els.fxLayer.appendChild(f);
      setTimeout(() => f.remove(), 1550);
    });
  }

  function spawnShockwave(pid, cls) {
    const s = findSeatElement(pid);
    if (!s) return;
    const r = s.getBoundingClientRect();
    const el = document.createElement("div");
    el.className = `seat-shockwave ${cls}`;
    el.style.left = `${r.left + r.width / 2}px`; el.style.top = `${r.top + r.height / 2}px`;
    els.fxLayer.appendChild(el);
    setTimeout(() => el.remove(), 700);
  }
  function tossFoldCards(pid) {
    const s = findSeatElement(pid);
    if (!s) return;
    const r = s.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    for (let i = 0; i < 2; i++) {
      const c = document.createElement("div");
      c.className = "fold-flying-card";
      c.style.left = `${cx + (i === 0 ? -8 : 8)}px`; c.style.top = `${cy}px`;
      els.fxLayer.appendChild(c);
      setTimeout(() => {
        c.style.left = `${cx + (i === 0 ? -22 : 22)}px`;
        c.style.top = `${cy + (pid === state.room?.me ? -65 : 65)}px`;
        c.style.transform = `translate(-50%, -50%) rotate(${i === 0 ? -18 : 22}deg) scale(0.7)`;
        c.style.opacity = "0";
      }, 20 + i * 40);
      setTimeout(() => c.remove(), 520);
    }
  }
  function flashVignette(cls) {
    els.screenVignette.className = "screen-vignette";
    void els.screenVignette.offsetWidth;
    els.screenVignette.classList.add(cls);
  }
  function shakeTable() {
    els.feltTable.classList.remove("table-shake");
    void els.feltTable.offsetWidth;
    els.feltTable.classList.add("table-shake");
  }
  function showPlaque(actor, main, cls, ms = 2100) {
    if (state.plaqueTimer) clearTimeout(state.plaqueTimer);
    els.actionCalloutLayer.innerHTML = "";
    const d = document.createElement("div");
    d.className = `action-plaque ${cls}`;
    d.innerHTML = `<span class="plaque-actor">${escapeHtml(actor)}</span><span class="plaque-main">${escapeHtml(main)}</span>`;
    els.actionCalloutLayer.appendChild(d);
    state.plaqueTimer = setTimeout(() => { d.remove(); state.plaqueTimer = null; }, ms);
  }
  function spawnConfetti(count = 44) {
    const colors = ["#f4c954", "#ff5e7e", "#3ba3e8", "#2ecc71", "#c864ff", "#fff2b2"];
    const cx = window.innerWidth / 2, cy = window.innerHeight * 0.34;
    for (let i = 0; i < count; i++) {
      const el = document.createElement("div");
      el.className = "confetti-piece";
      el.style.left = `${cx + (Math.random() - 0.5) * 140}px`;
      el.style.top = `${cy + (Math.random() - 0.5) * 40}px`;
      el.style.background = colors[i % colors.length];
      el.style.setProperty("--dx", `${(Math.random() - 0.5) * 480}px`);
      el.style.setProperty("--dy", `${130 + Math.random() * 340}px`);
      el.style.setProperty("--rot", `${(Math.random() - 0.5) * 900}deg`);
      el.style.setProperty("--dur", `${1.2 + Math.random() * 0.9}s`);
      els.fxLayer.appendChild(el);
      setTimeout(() => el.remove(), 2200);
    }
  }
  function spawnFirework(cx, cy, colors, n = 34, r = 175) {
    const ring = document.createElement("div");
    ring.className = "fw-ring";
    ring.style.left = `${cx}px`; ring.style.top = `${cy}px`;
    ring.style.setProperty("--ring-color", colors[0]);
    els.fxLayer.appendChild(ring);
    setTimeout(() => ring.remove(), 900);
    for (let i = 0; i < n; i++) {
      const ang = (Math.PI * 2 * i) / n + (Math.random() - 0.5) * 0.15;
      const dist = r * (0.45 + Math.random() * 0.6);
      const sp = document.createElement("div");
      sp.className = "fw-spark";
      sp.style.left = `${cx}px`; sp.style.top = `${cy}px`;
      sp.style.color = colors[i % colors.length];
      sp.style.background = colors[i % colors.length];
      sp.style.setProperty("--dx", `${Math.cos(ang) * dist}px`);
      sp.style.setProperty("--dy", `${Math.sin(ang) * dist + 24}px`);
      els.fxLayer.appendChild(sp);
      setTimeout(() => sp.remove(), 1400);
    }
  }
  function triggerBigHandCelebration(level, handName) {
    if (!level || level < 7) return;
    const tier = Math.min(10, Math.max(5, Number(level)));
    const kickers = { 7: "FULL HOUSE", 8: "FOUR OF A KIND", 9: "STRAIGHT FLUSH", 10: "ROYAL FLUSH" };
    const icons = { 7: "🏠 ", 8: "💣 ", 9: "🌟 ", 10: "👑 " };
    els.fxLayer.querySelectorAll(".big-hand-banner").forEach((n) => n.remove());
    const b = document.createElement("div");
    b.className = `big-hand-banner tier-${tier}`;
    b.innerHTML = `<span class="bh-kicker">${kickers[tier] || "BIG HAND"}</span><span class="bh-title">${icons[tier] || ""}${escapeHtml(handName)}！</span>`;
    els.fxLayer.appendChild(b);
    setTimeout(() => b.remove(), 2900);
    sfx.bigHandFanfare(tier);
    flashVignette(tier >= 9 ? "flash-bighand-9" : (tier >= 8 ? "flash-bighand-8" : "flash-bighand-6"));
    if (tier >= 9) shakeTable();
    spawnFirework(window.innerWidth * 0.5, window.innerHeight * 0.28, ["#ffe680", "#ff5e7e", "#4be1ec", "#fff"], tier >= 9 ? 54 : 38, tier >= 9 ? 220 : 170);
    spawnConfetti(tier >= 9 ? 84 : 50);
  }

  function showSeatBubble(pid, text, variant = "") {
    const seat = findSeatElement(pid);
    if (!seat) return;
    const r = seat.getBoundingClientRect();
    if (r.width > 0) {
      const div = document.createElement("div");
      div.className = "float-bubble floating-fixed" + (variant ? " " + variant : "");
      div.textContent = text;
      div.style.left = `${r.left + r.width / 2}px`;
      div.style.top = "-9999px";
      els.fxLayer.appendChild(div);
      const bw = div.offsetWidth || 120, bh = div.offsetHeight || 28;
      div.style.left = `${Math.min(window.innerWidth - bw / 2 - 8, Math.max(bw / 2 + 8, r.left + r.width / 2))}px`;
      div.style.top = `${Math.max(8, r.top - bh - 6)}px`;
      setTimeout(() => div.remove(), 3200);
    }
  }

  function playActionFX(ev) {
    const { player_id: pid, player_name: name, action_type: type, label, amount } = ev;
    const seat = findSeatElement(pid);
    if (seat) { seat.classList.remove("seat-act-pop"); void seat.offsetWidth; seat.classList.add("seat-act-pop"); }
    if (type === "check") {
      showPlaque(name, label, "plaque-check", 1900);
      spawnShockwave(pid, "wave-cyan");
      sfx.check();
    } else if (type === "call") {
      showPlaque(name, label, "plaque-call", 2050);
      spawnShockwave(pid, "wave-green");
      sfx.call();
      if (amount > 0) tossChips(pid, amount, 4);
    } else if (type === "bet") {
      showPlaque(name, label, "plaque-raise", 2200);
      spawnShockwave(pid, "wave-gold");
      flashVignette("flash-raise");
      sfx.bet();
      if (amount > 0) tossChips(pid, amount, 5);
    } else if (type === "raise") {
      showPlaque(name, "🔥 " + label, "plaque-raise", 2300);
      spawnShockwave(pid, "wave-gold");
      flashVignette("flash-raise");
      sfx.raise();
      if (amount > 0) tossChips(pid, amount, 6);
    } else if (type === "all_in") {
      showPlaque(name, "💥 " + label + "！", "plaque-allin", 2600);
      spawnShockwave(pid, "wave-fire");
      flashVignette("flash-allin");
      shakeTable();
      sfx.allIn();
      if (amount > 0) tossChips(pid, amount, 9);
    } else if (type === "fold") {
      showPlaque(name, "弃牌 ✕", "plaque-fold", 1850);
      tossFoldCards(pid);
      sfx.fold();
    }
  }

  // ==================== 扑克牌渲染 ====================
  function createCardEl(card, { animMode = "", delayMs = 0, isBest = false, isDim = false } = {}) {
    const div = document.createElement("div");
    if (!card) {
      div.className = "playing-card back" + (animMode === "deal" ? " anim-deal" : "");
      if (delayMs) div.style.setProperty("--deal-delay", `${delayMs}ms`);
      return div;
    }
    const isRed = card.suit === "hearts" || card.suit === "diamonds";
    const color = isRed ? "red" : "black";
    const rankSrc = `/assets/ranks/${color}_${encodeURIComponent(card.label)}.png`;
    const suitSrc = `/assets/suits/${color}_${card.suit}.png`;
    div.className = "playing-card"
      + (isRed ? " red" : "")
      + (animMode === "flip" ? " anim-flip" : (animMode === "deal" ? " anim-deal" : ""))
      + (isBest ? " is-best-card" : "")
      + (isDim ? " is-dim-card" : "");
    if (animMode === "flip" && delayMs) div.style.setProperty("--flip-delay", `${delayMs}ms`);
    if (animMode === "deal" && delayMs) div.style.setProperty("--deal-delay", `${delayMs}ms`);
    div.innerHTML = `
      <div class="card-corner">
        <img class="card-rank-img" src="${rankSrc}" alt="${escapeHtml(card.label)}" draggable="false" />
        <img class="card-suit-img" src="${suitSrc}" alt="${escapeHtml(card.symbol)}" draggable="false" />
      </div>
      <div class="card-center-suit">
        <img class="card-center-suit-img" src="${suitSrc}" alt="" aria-hidden="true" draggable="false" />
      </div>
    `;
    return div;
  }

  function renderCards(container, cards, { mini = false, animMode = "", bestIds = null, dimRest = false } = {}) {
    container.innerHTML = "";
    container.classList.add("cards-hand");
    container.classList.toggle("mini", !!mini);
    if (!cards || !cards.length) return;
    cards.forEach((c, idx) => {
      const isBest = Boolean(c && bestIds && bestIds.has(c.id));
      const isDim = Boolean(c && bestIds && dimRest && !isBest);
      container.appendChild(createCardEl(c, { animMode, delayMs: idx * 80, isBest, isDim }));
    });
  }

  function renderPosBadgeHtml(tag) {
    if (!tag) return "";
    const cls = tag.includes("D") ? "pos-d" : (tag === "SB" ? "pos-sb" : (tag === "BB" ? "pos-bb" : "pos-utg"));
    return `<span class="pos-badge ${cls}">${escapeHtml(tag)}</span>`;
  }

  function getRoundBubbleClass(text) {
    if (!text) return "";
    if (/全压/.test(text)) return "act-allin";
    if (/加注|下注/.test(text)) return "act-raise";
    if (/弃牌|超时/.test(text)) return "act-fold";
    if (/过牌/.test(text)) return "act-check";
    return "";
  }

  // ==================== 随机昵称 ====================
  const RANDOM_NICKNAMES = [
    "摸鱼高进", "带薪All-in", "工位翻牌王", "茶水间KK", "会议室暗三条",
    "AA不输局", "河牌绝杀侠", "准点收底池", "坚果牌守卫", "咖啡听花手",
    "带薪诈唬官", "午休德州王", "PPT河牌侠", "周会读牌师", "边池收割机",
    "顶对铁头娃", "顺子锦鲤", "葫芦小能手", "冷跟摸鱼王", "工牌赌神",
    "划水高进", "大盲守门员", "松凶阿星", "紧凶十三妹", "稳健买花客",
  ];
  function rollRandomNickname() {
    const cur = els.nicknameInput.value.trim();
    const pool = RANDOM_NICKNAMES.filter((n) => n !== cur);
    const pick = pool[Math.floor(Math.random() * pool.length)] || RANDOM_NICKNAMES[0];
    els.nicknameInput.value = pick;
    state.playerName = pick;
    writePref("dz_player_name", pick);
    sfx.uiClick();
    els.btnRandomName.classList.remove("rolling");
    void els.btnRandomName.offsetWidth;
    els.btnRandomName.classList.add("rolling");
  }

  // ==================== WebSocket ====================
  let reconnectTimer = null;
  function connectWS() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    state.ws = ws;
    ws.onopen = () => {
      state.connected = true;
      els.connBadge.textContent = "已连接";
      els.connBadge.className = "conn-badge online";
      if (state.roomCode && state.playerId) {
        sendWS({ type: "join_room", room_code: state.roomCode, player_id: state.playerId, name: state.playerName || "玩家" });
      }
    };
    ws.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch { return; }
      handleServerMessage(msg);
    };
    ws.onclose = () => {
      state.connected = false;
      els.connBadge.textContent = "连接断开，正在重连...";
      els.connBadge.className = "conn-badge offline";
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connectWS, 1800);
    };
    ws.onerror = () => ws.close();
  }
  function sendWS(payload) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      showToast("尚未连接到服务器，请稍候...", true);
      return false;
    }
    state.ws.send(JSON.stringify(payload));
    return true;
  }
  function clearRoomSession() {
    state.roomCode = "";
    state.room = null;
    sessionStorage.removeItem("dz_room_code");
    const u = new URL(location.href); u.searchParams.delete("room");
    history.replaceState({}, "", u.toString());
  }

  function handleServerMessage(msg) {
    if (msg.type === "error") {
      showToast(msg.message || "操作失败", true);
      if (msg.message && msg.message.includes("未找到房间")) clearRoomSession();
      return;
    }
    if (msg.type === "joined") {
      state.roomCode = msg.room_code;
      state.playerId = msg.player_id;
      sessionStorage.setItem("dz_room_code", state.roomCode);
      sessionStorage.setItem("dz_player_id", state.playerId);
      const u = new URL(location.href); u.searchParams.set("room", state.roomCode);
      history.replaceState({}, "", u.toString());
      els.lobbyView.classList.add("hidden");
      els.tableView.classList.remove("hidden");
      return;
    }
    if (msg.type === "left") {
      clearRoomSession();
      clearTableChips();
      stopTurnCountdown();
      stopAutoNextCountdown();
      state.lastHandNumber = 0;
      state.lastBoardCount = 0;
      state.lastChatId = null;
      state.lastGrantCount = null;
      state.lastLedgerEventId = null;
      state.lastNotifiedLoanId = null;
      els.tableView.classList.add("hidden");
      els.lobbyView.classList.remove("hidden");
      closePopover(); closeShowdownModal(); closeInfoModal(); closeLeaveModal();
      closeLedgerModal(); closeGrantModal(); closeLoanModal(); closeLoanIncomingModal();
      return;
    }
    if (msg.type === "state") {
      state.room = msg.data;
      renderRoom(state.room);
    }
  }

  // ==================== 倒计时引擎 ====================
  function stopTurnCountdown() {
    if (state.turnTimerInterval) { clearInterval(state.turnTimerInterval); state.turnTimerInterval = null; }
    state.turnDeadlineMs = null;
    state.lastTickSec = null;
  }
  function updateCountdownDisplay() {
    const room = state.room;
    if (!room || room.status !== "playing" || room.in_runout || !room.current_turn_id || !room.turn_timeout || state.turnDeadlineMs === null) {
      els.yourTurnPill.textContent = "⚡ 轮到你行动！";
      els.yourTurnPill.classList.remove("is-urgent");
      return;
    }
    const sec = Math.ceil(Math.max(0, state.turnDeadlineMs - Date.now()) / 1000);
    const urgent = sec <= 5;
    if (room.current_turn_id === room.me) {
      els.yourTurnPill.textContent = `⚡ 轮到你 · ${sec}s`;
      els.yourTurnPill.classList.toggle("is-urgent", urgent);
      if (sec > 0 && sec <= 3 && state.lastTickSec !== sec) { state.lastTickSec = sec; sfx.countdownTick(sec); }
    } else {
      const pill = els.opponentsLayer.querySelector(`[data-countdown-pid="${room.current_turn_id}"]`);
      if (pill) { pill.textContent = `⏱ ${sec}s`; pill.classList.toggle("is-urgent", urgent); }
    }
  }
  function syncTurnCountdown(room) {
    if (room.status === "playing" && !room.in_runout && room.current_turn_id && room.turn_timeout > 0 && typeof room.turn_remaining_ms === "number") {
      state.turnDeadlineMs = Date.now() + room.turn_remaining_ms;
      state.lastTickSec = null;
      if (!state.turnTimerInterval) state.turnTimerInterval = setInterval(updateCountdownDisplay, 150);
      updateCountdownDisplay();
    } else {
      stopTurnCountdown();
      updateCountdownDisplay();
    }
  }
  function stopAutoNextCountdown() {
    if (state.autoNextInterval) { clearInterval(state.autoNextInterval); state.autoNextInterval = null; }
    state.autoNextDeadlineMs = null;
  }
  function updateAutoNextDisplay() {
    const room = state.room;
    if (!room || room.status !== "showdown" || state.autoNextDeadlineMs === null) return;
    const sec = Math.max(0, Math.ceil((state.autoNextDeadlineMs - Date.now()) / 1000));
    const amHost = room.host_id === room.me;
    if (amHost && !els.btnStartHand.classList.contains("hidden")) {
      els.btnStartHand.textContent = sec > 0 ? `下一局 (${sec}s)` : "正在开始...";
    }
    if (!amHost && !els.btnRequestPause.classList.contains("hidden")) {
      els.btnRequestPause.textContent = sec > 0 ? `✋ 请求暂停 (${sec}s)` : "✋ 请求暂停";
    }
  }
  function syncAutoNextCountdown(room) {
    if (room.status === "showdown" && room.hand_number > 0 && typeof room.auto_next_remaining_ms === "number") {
      state.autoNextDeadlineMs = Date.now() + room.auto_next_remaining_ms;
      if (!state.autoNextInterval) state.autoNextInterval = setInterval(updateAutoNextDisplay, 250);
      updateAutoNextDisplay();
    } else stopAutoNextCountdown();
  }

  // ==================== 主渲染 ====================
  function layoutOpponentSeats() {
    const layer = els.opponentsLayer;
    const arena = layer.closest(".arena-wrap");
    const seats = layer.querySelectorAll(".seat-card");
    const n = seats.length;
    if (window.innerWidth <= 860) { arena.classList.remove("seats-two-rows"); arena.style.removeProperty("--pc-seat-w"); return; }
    arena.classList.remove("seats-two-rows");
    arena.style.removeProperty("--pc-seat-w");
    if (n < 2) return;
    const gapX = parseFloat(getComputedStyle(layer).columnGap) || 10;
    const lw = layer.clientWidth;
    const fullW = parseFloat(getComputedStyle(seats[0]).width) || 180;
    if (n * fullW + (n - 1) * gapX <= lw) return;
    const oneRow = Math.floor((lw - (n - 1) * gapX) / n);
    if (oneRow >= Math.max(145, fullW * 0.78)) { arena.style.setProperty("--pc-seat-w", `${oneRow}px`); return; }
    const cols = Math.ceil(n / 2);
    const fitW = Math.max(138, Math.min(fullW, Math.floor((lw - (cols - 1) * gapX) / cols)));
    arena.style.setProperty("--pc-seat-w", `${fitW}px`);
    arena.classList.add("seats-two-rows");
  }

  function renderCommunityBoard(room, isNewHand = false) {
    const cards = room.community_cards || [];
    const showBoard = room.status !== "waiting";
    els.streetBadge.classList.toggle("hidden", !showBoard);
    if (showBoard) {
      if (room.in_runout) {
        els.streetBadge.textContent = "🔥 全压跑牌 RUNOUT";
        els.streetBadge.className = "street-badge is-runout";
      } else {
        const en = { preflop: "PREFLOP", flop: "FLOP", turn: "TURN", river: "RIVER", showdown: "SHOWDOWN" }[room.street] || "";
        els.streetBadge.textContent = `${room.street_name} ${en}`.trim();
        els.streetBadge.className = "street-badge";
      }
    }

    const me = room.players.find((p) => p.player_id === room.me);
    let highlightIds = null;
    let dimRest = false;
    if (room.status === "showdown" && room.winning_best_card_ids && room.winning_best_card_ids.length) {
      highlightIds = new Set(room.winning_best_card_ids);
      dimRest = true;
    } else if (me && me.best_card_ids && me.best_card_ids.length && cards.length >= 3 && !me.folded) {
      highlightIds = new Set(me.best_card_ids);
    }

    const prevCount = state.lastBoardCount;
    state.lastBoardCount = cards.length;
    els.communityCards.innerHTML = "";
    for (let i = 0; i < 5; i++) {
      if (i < cards.length) {
        const isNew = i >= prevCount;
        const c = cards[i];
        const isBest = Boolean(highlightIds && highlightIds.has(c.id));
        const isDim = Boolean(highlightIds && dimRest && !isBest);
        els.communityCards.appendChild(createCardEl(c, {
          animMode: isNew ? "flip" : "",
          delayMs: isNew ? (i - prevCount) * 140 : 0,
          isBest,
          isDim,
        }));
      } else if (showBoard) {
        els.communityCards.appendChild(createCardEl(null, {
          animMode: isNewHand ? "deal" : "",
          delayMs: isNewHand ? i * 75 : 0,
        }));
      } else {
        const ph = document.createElement("div");
        ph.className = "board-placeholder";
        els.communityCards.appendChild(ph);
      }
    }
  }

  function renderRoom(room) {
    const isNewHand = room.hand_number !== state.lastHandNumber && room.status === "playing";
    if (isNewHand) {
      state.lastHandNumber = room.hand_number;
      state.lastBoardCount = 0;
      clearTableChips();
      closeShowdownModal();
      closeInfoModal();
      closeGrantModal();
      closeLoanModal();
      closeLoanIncomingModal();
      closePopover();
      sfx.deal();
      showPlaque(`第 ${room.hand_number} 局`, "🃏 发底牌 · 下盲注！", "plaque-street", 1900);
    }

    els.displayRoomCode.textContent = room.room_code;
    els.potAmount.textContent = room.pot;
    els.handNumDisplay.textContent = room.hand_number;
    els.blindsDisplay.textContent = `${room.config.small_blind}/${room.config.big_blind}`;
    const ante = room.config.ante || 0;
    els.anteMeta.classList.toggle("hidden", ante <= 0);
    els.anteDisplay.textContent = ante;
    els.currentBetDisplay.textContent = room.current_bet;

    const me = room.players.find((p) => p.player_id === room.me);
    const amHost = room.host_id === room.me;

    els.inGameAiSpeed.value = room.config.ai_speed || "normal";
    els.inGameAiSpeed.disabled = !amHost;
    syncCustomSelect(els.inGameAiSpeed);
    els.mAiSpeed.value = room.config.ai_speed || "normal";
    els.mAiSpeed.disabled = !amHost;
    syncCustomSelect(els.mAiSpeed);

    // 顺时针排列对手
    const mySeat = me ? me.seat : 0;
    const maxSeats = room.config.max_players || 6;
    const others = room.players
      .filter((p) => p.player_id !== room.me)
      .sort((a, b) => ((a.seat - mySeat + maxSeats) % maxSeats) - ((b.seat - mySeat + maxSeats) % maxSeats));

    const winBestIds = (room.status === "showdown" && room.winning_best_card_ids?.length)
      ? new Set(room.winning_best_card_ids) : null;

    els.opponentsLayer.dataset.count = String(others.length);
    els.opponentsLayer.innerHTML = "";
    others.forEach((p) => {
      const card = document.createElement("div");
      const isOut = p.in_hand && p.folded;
      card.dataset.playerId = p.player_id;
      card.title = "点击查看行动历史";
      card.className = "seat-card"
        + (p.is_turn ? " is-turn" : "")
        + (isOut ? " is-out" : "")
        + (!p.connected && !p.is_bot ? " is-offline" : "");

      const posHtml = renderPosBadgeHtml(p.position_tag);
      const badges = [
        posHtml,
        p.is_host ? '<span class="badge badge-host">房主</span>' : "",
        p.is_bot ? '<span class="badge badge-bot">AI</span>' : "",
        (!p.is_bot && p.auto_play) ? '<span class="badge badge-auto">托管</span>' : "",
      ].join("");
      const kickHtml = (amHost && p.is_bot && room.status !== "playing")
        ? `<button class="btn-kick-bot" data-bot-id="${p.player_id}" title="移除机器人">✕</button>` : "";

      const cdHtml = (p.is_turn && room.turn_timeout > 0)
        ? `<span class="turn-countdown-pill" data-countdown-pid="${p.player_id}">⏱ ${Math.ceil((room.turn_remaining_ms || 0) / 1000)}s</span>`
        : (p.is_turn ? '<span class="turn-countdown-pill">⚡ 思考中</span>' : "");
      const roundBubble = (room.status === "playing" && p.round_action)
        ? `<div class="round-action-bubble ${getRoundBubbleClass(p.round_action)}">${escapeHtml(p.round_action)}</div>` : "";
      const topBubbleRow = (cdHtml || roundBubble) ? `<div class="seat-status-bubbles">${cdHtml}${roundBubble}</div>` : "";

      let cardsHtml = "";
      if (p.cards && p.cards.length) {
        const overlay = p.folded
          ? '<span class="card-state-overlay folded">✕ 已弃牌</span>'
          : (p.all_in && !p.hand_name ? '<span class="card-state-overlay allin">🔥 全压</span>' : "");
        const handTag = p.hand_name
          ? `<span class="hand-type-badge seat-hand-badge">${escapeHtml(p.hand_name)}</span>` : "";
        cardsHtml = `<div class="cards-stage"><div class="cards-slot"></div>${overlay}</div>${handTag}`;
      } else {
        let wt = "等待下一局", wc = "";
        if (!p.connected && !p.is_bot) { wt = "离线"; }
        else if (p.is_busted) { wt = "筹码归零"; wc = " is-busted"; }
        else if (room.hand_number === 0) {
          if (p.is_host) { wt = "房主就绪"; wc = " is-ready"; }
          else if (p.ready) { wt = "✓ 已准备"; wc = " is-ready"; }
          else wt = "未准备";
        }
        cardsHtml = `<span class="seat-waiting-pill${wc}">${wt}</span>`;
      }

      const streetBetHtml = (room.status === "playing" && p.street_bet > 0)
        ? `<span class="street-bet-pill">注 ${p.street_bet}</span>` : "";

      card.innerHTML = `
        <div class="seat-bubble-slot">
          <div class="seat-chat-slot"></div>
          ${topBubbleRow}
        </div>
        <div class="seat-top">
          <div class="seat-name-wrap">${badges}<span class="seat-name">${escapeHtml(p.name)}</span></div>
          ${kickHtml}
        </div>
        <div class="seat-cards-row">${cardsHtml}</div>
        <div class="seat-meta">
          <span class="seat-chips">● ${p.chips}</span>
          ${streetBetHtml}
          <span class="seat-bet">${p.bet_total ? `总${p.bet_total}` : ""}</span>
        </div>
      `;
      const slot = card.querySelector(".cards-slot");
      if (slot) {
        renderCards(slot, p.cards, {
          mini: true,
          animMode: isNewHand ? "deal" : "",
          bestIds: (p.revealed_cards || (room.status === "showdown" && !p.folded)) ? winBestIds : null,
        });
      }
      card.addEventListener("click", () => openPlayerHistoryModal(p));
      const kb = card.querySelector(".btn-kick-bot");
      if (kb) kb.addEventListener("click", (e) => { e.stopPropagation(); sendWS({ type: "remove_bot", bot_id: p.player_id }); });
      els.opponentsLayer.appendChild(card);
    });
    layoutOpponentSeats();

    // 渲染公共牌
    renderCommunityBoard(room, isNewHand);

    // 渲染自己区域
    if (me) {
      els.mySeatArea.classList.toggle("is-turn", me.is_turn);
      els.mySeatArea.classList.toggle("is-out", Boolean(me.in_hand && me.folded));
      els.yourTurnPill.classList.toggle("hidden", !me.is_turn);
      if (me.is_turn && !state.wasMyTurn) {
        sfx.yourTurn();
        if (navigator.vibrate && !me.auto_play) { try { navigator.vibrate([120, 60, 120]); } catch {} }
      }
      state.wasMyTurn = me.is_turn;
      syncBackgroundTurnAlert(Boolean(room.status === "playing" && !room.in_runout && me.is_turn && !me.auto_play));

      if (me.position_tag) {
        els.myPosBadge.outerHTML = renderPosBadgeHtml(me.position_tag).replace('<span ', '<span id="my-pos-badge" ');
        els.myPosBadge = $("my-pos-badge");
      } else {
        els.myPosBadge.className = "pos-badge hidden";
      }
      els.myHostBadge.classList.toggle("hidden", !me.is_host);
      els.myAutoBadge.classList.toggle("hidden", !me.auto_play);
      els.btnAutoPlay.classList.toggle("is-active", Boolean(me.auto_play));
      els.btnAutoPlayLabel.textContent = me.auto_play ? "托管中" : "托管";
      els.mBtnAutoPlayLabel.textContent = me.auto_play ? "取消 AI 托管" : "开启 AI 托管";
      els.myName.textContent = me.name;

      if (room.status === "waiting" && room.hand_number === 0 && !amHost) {
        if (me.is_busted) { els.myReadyBadge.textContent = "💸 筹码不足"; els.myReadyBadge.className = "ready-badge is-busted"; }
        else if (me.ready) { els.myReadyBadge.textContent = "✓ 已准备"; els.myReadyBadge.className = "ready-badge is-ready"; }
        else { els.myReadyBadge.textContent = "⏳ 未准备"; els.myReadyBadge.className = "ready-badge is-unready"; }
      } else els.myReadyBadge.className = "ready-badge hidden";

      if (room.status === "playing" && me.round_action && !me.is_turn) {
        els.myRoundBubble.textContent = me.round_action;
        els.myRoundBubble.className = "round-action-bubble " + getRoundBubbleClass(me.round_action);
      } else els.myRoundBubble.className = "round-action-bubble hidden";

      els.myChips.textContent = me.chips;
      els.myStreetBetPill.classList.toggle("hidden", !(room.status === "playing" && me.street_bet > 0));
      els.myStreetBetPill.textContent = `本街 ${me.street_bet}`;
      els.myBetTotal.textContent = me.bet_total ? `总投入 ${me.bet_total}` : "";

      const myBest = (me.best_card_ids && me.best_card_ids.length && room.community_cards.length >= 3 && !me.folded)
        ? new Set(me.best_card_ids) : null;
      renderCards(els.myCards, me.cards, { animMode: isNewHand ? "deal" : "", bestIds: myBest });

      if (me.in_hand && me.folded) {
        els.myCardState.textContent = "✕ 已弃牌";
        els.myCardState.className = "card-state-overlay folded on-faceup";
      } else if (me.in_hand && me.all_in) {
        els.myCardState.textContent = "🔥 全压";
        els.myCardState.className = "card-state-overlay allin on-faceup";
      } else els.myCardState.className = "card-state-overlay hidden";

      if (me.hand_name && !me.folded) {
        els.myHandBadge.textContent = me.hand_name;
        els.myHandBadge.classList.remove("hidden");
      } else els.myHandBadge.classList.add("hidden");
    }

    syncTurnCountdown(room);

    // 盲注抛筹码特效
    if (isNewHand) {
      state.tableChipsHand = room.hand_number;
      room.players.filter((p) => p.in_hand && p.bet_total > 0).forEach((p, idx) => {
        setTimeout(() => tossChips(p.player_id, p.bet_total, 2), 90 + idx * 70);
      });
    } else if (room.status === "playing" && room.pot > 0 && state.tableChipCount === 0 && state.tableChipsHand !== room.hand_number) {
      state.tableChipsHand = room.hand_number;
      splitAmountToChips(room.pot, 16).forEach((d) => addChipToPile(d));
    }

    // 发街音效与铭牌
    if (room.last_street_event && room.last_street_event.id !== state.lastStreetId) {
      const isInitial = state.lastStreetId === null;
      state.lastStreetId = room.last_street_event.id;
      if (!isInitial && room.last_street_event.count_new > 0) {
        sfx.flipBoard(room.last_street_event.count_new);
        showPlaque(room.last_street_event.street_name, `发出 ${room.last_street_event.count_new} 张公共牌`, "plaque-street", 1700);
      }
    }

    // 动作特效
    if (room.last_action_event && room.last_action_event.id !== state.lastActionId) {
      const isInitial = state.lastActionId === null;
      state.lastActionId = room.last_action_event.id;
      if (!isInitial) playActionFX(room.last_action_event);
    }

    // 聊天气泡
    if (room.last_chat_event && room.last_chat_event.id !== state.lastChatId) {
      const isInitial = state.lastChatId === null;
      state.lastChatId = room.last_chat_event.id;
      if (!isInitial) {
        showSeatBubble(room.last_chat_event.player_id, room.last_chat_event.text, "chat-bubble");
        sfx.chatNotify();
      }
    }

    // 筹码发放 / 借贷音效
    if (room.ledger) {
      const gc = Number(room.ledger.grant_count || 0);
      const latestEv = (room.ledger.events && room.ledger.events[0]) || null;
      if (state.lastGrantCount === null) {
        state.lastGrantCount = gc; state.lastLedgerEventId = latestEv ? latestEv.id : "";
      } else {
        if (gc > state.lastGrantCount) sfx.grantChips();
        else if (latestEv && latestEv.id !== state.lastLedgerEventId && latestEv.kind === "loan") sfx.loanAccept();
        state.lastGrantCount = gc; state.lastLedgerEventId = latestEv ? latestEv.id : "";
      }
    }

    // 边池条
    const sps = room.side_pots || [];
    els.sidePotsBar.classList.toggle("hidden", room.status !== "playing" || sps.length <= 1);
    els.sidePotsBar.innerHTML = sps.map((sp) => `<span class="side-pot-pill">${escapeHtml(sp.label)} ${sp.amount}</span>`).join("");

    els.btnEditRules.classList.toggle("hidden", !amHost || room.status === "playing");
    els.mBtnEditRules.classList.toggle("hidden", !amHost || room.status === "playing");

    // 局末结算
    if (room.status === "showdown" && room.last_result && room.last_result.winners.length) {
      const wNames = room.last_result.winners.map((w) => w.hand_name && w.hand_name !== "未亮牌" ? `${w.name}（${w.hand_name}）` : w.name).join("、");
      els.resultBanner.textContent = `🏆 ${wNames} 赢得 ${room.last_result.pot} 筹码`;
      els.resultBanner.classList.remove("hidden");
      if (room.hand_number !== state.lastResultHand) {
        state.lastResultHand = room.hand_number;
        const maxLv = Math.max(0, ...room.last_result.winners.map((w) => Number(w.hand_level || 0)));
        const topW = room.last_result.winners.find((w) => Number(w.hand_level || 0) === maxLv);
        setTimeout(() => {
          sfx.sweepWin();
          sweepChipsToWinners(room.last_result.winners);
          if (maxLv >= 7 && topW) triggerBigHandCelebration(maxLv, topW.hand_name);
          else spawnConfetti();
          setTimeout(() => openShowdownModal(state.room || room), 900);
        }, 320);
      } else if (!els.showdownModal.classList.contains("hidden")) {
        // 若赢家刚刚点了「亮牌」，实时刷新结算弹窗
        openShowdownModal(room);
      }
    } else els.resultBanner.classList.add("hidden");

    // 操作栏
    const act = room.my_actions;
    if (room.status === "playing") {
      els.dockLobby.classList.add("hidden");
      els.dockPlaying.classList.remove("hidden");
      els.tableCenterHint.classList.add("hidden");

      els.btnFold.disabled = !act.can_fold;
      if (act.can_check) {
        els.btnCheckCall.disabled = false;
        els.btnCheckCall.textContent = "过牌";
        els.btnCheckCall.className = "btn btn-info";
      } else if (act.can_call) {
        els.btnCheckCall.disabled = false;
        els.btnCheckCall.textContent = act.is_all_in_call ? `全压跟注 ${act.call_cost}` : `跟注 ${act.call_cost}`;
        els.btnCheckCall.className = "btn btn-primary";
      } else {
        els.btnCheckCall.disabled = true;
        els.btnCheckCall.textContent = "过牌/跟注";
        els.btnCheckCall.className = "btn btn-primary";
      }

      els.btnRaise.disabled = !act.can_raise;
      els.btnRaise.textContent = act.is_open_bet ? "下注" : "加注";
      els.btnAllIn.disabled = !act.can_raise;
      els.btnAllIn.textContent = act.can_raise ? `全压 ${act.max_raise_to}` : "全压";
      if (!act.can_fold && !act.can_check && !act.can_call) closePopover();
    } else {
      els.dockPlaying.classList.add("hidden");
      els.dockLobby.classList.remove("hidden");
      closePopover();

      els.btnStartHand.classList.toggle("hidden", !amHost);
      els.btnStartHand.disabled = !act.can_start;
      els.btnStartHand.textContent = room.hand_number > 0 ? "下一局" : "开始游戏";

      const autoPaused = Boolean(amHost && room.status === "showdown" && room.hand_number > 0 && room.auto_next_paused && Number(room.config.auto_next_seconds || 0) > 0);
      els.btnPauseAuto.classList.toggle("hidden", !(act.can_pause_auto_next || autoPaused));
      els.btnPauseAuto.disabled = autoPaused;
      els.btnPauseAuto.textContent = autoPaused ? "已暂停" : "⏸ 暂停";
      els.btnRequestPause.classList.toggle("hidden", !act.can_request_pause);
      els.btnShowCards.classList.toggle("hidden", !act.can_show_cards);

      const showReady = !amHost && act.can_ready;
      els.btnReady.classList.toggle("hidden", !showReady);
      if (showReady) {
        els.btnReady.textContent = act.is_ready ? "取消准备" : "准备";
        els.btnReady.className = act.is_ready ? "btn btn-secondary" : "btn btn-primary";
      }
      els.btnAddBot.classList.toggle("hidden", !(amHost && room.players.length < room.config.max_players));
      els.btnGrantChips.classList.toggle("hidden", !act.can_grant);
      els.btnBorrowChips.classList.toggle("hidden", !act.can_borrow);
      els.btnShowLastReveal.classList.toggle("hidden", !room.last_result);

      const preq = room.pause_request_event;
      if (preq && preq.id !== state.lastPauseReqId) {
        state.lastPauseReqId = preq.id;
        if (preq.player_id !== room.me) showToast(`✋ ${preq.player_name} 请求暂停下一局倒计时`);
      }

      const myPending = room.my_pending_loans || [];
      let hint = "", centerHint = "";
      if (myPending.length) hint = `已向 ${myPending[0].lender_name} 发起借款 ${myPending[0].amount}，等待确认`;
      else if (act.is_busted) hint = "筹码已归零，请借款或请房主发筹码";
      else if (room.players.length < 2) centerHint = `人数不足（${room.players.length}/${room.config.max_players}），请邀请好友或添加机器人`;
      else if (room.hand_number > 0) hint = act.start_block_reason || "";
      else if (amHost) hint = act.can_start ? "" : (act.start_block_reason || "等待玩家准备...");
      else hint = act.is_ready ? "已准备，等待房主开始" : "请点击准备";
      els.waitingHint.textContent = hint;
      els.waitingHint.classList.toggle("hidden", !hint);
      els.tableCenterHint.textContent = centerHint;
      els.tableCenterHint.classList.toggle("hidden", !centerHint);
    }

    syncAutoNextCountdown(room);
    syncIncomingLoanModal(room);
    if (!els.ledgerModal.classList.contains("hidden")) renderLedger(room);

    els.logList.innerHTML = "";
    room.logs.forEach((it) => {
      const div = document.createElement("div");
      div.className = "log-item " + (it.kind || "info");
      div.textContent = it.text;
      els.logList.appendChild(div);
    });
    els.logList.scrollTop = els.logList.scrollHeight;
  }

  // ==================== 加注滑块 & 全压确认浮层 ====================
  function openRaisePopover() {
    if (!state.room) return;
    const act = state.room.my_actions;
    if (!act.can_raise) return;
    const me = state.room.players.find((p) => p.player_id === state.room.me);
    const myStreetBet = me ? me.street_bet : 0;
    const verb = act.is_open_bet ? "下注" : "加注至";
    const step = Math.max(1, state.room.config.small_blind || 5);
    state.popoverMode = "raise";
    els.popoverTitle.textContent = `${verb}（最小 ${act.min_raise_to} / 全压 ${act.max_raise_to}）`;
    els.popoverBody.innerHTML = "";

    const presetRow = document.createElement("div");
    presetRow.className = "raise-presets-row";
    const slider = document.createElement("input");
    slider.type = "range";
    slider.className = "raise-range";
    slider.min = String(act.min_raise_to);
    slider.max = String(act.max_raise_to);
    slider.step = String(step);
    slider.value = String(act.min_raise_to);

    const numInput = document.createElement("input");
    numInput.type = "number";
    numInput.className = "raise-num-input";
    numInput.min = String(act.min_raise_to);
    numInput.max = String(act.max_raise_to);
    numInput.step = String(step);
    numInput.value = String(act.min_raise_to);

    const metaNote = document.createElement("span");
    metaNote.className = "raise-meta-note";
    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "btn btn-gold btn-sm";
    const presetBtns = [];

    const syncPresetHighlight = (val) => {
      presetBtns.forEach(({ btn, target }) => {
        const active = target === val;
        btn.classList.toggle("is-selected", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
      });
    };

    const updateVal = (v) => {
      const clamped = Math.max(act.min_raise_to, Math.min(act.max_raise_to, Math.round(Number(v) || act.min_raise_to)));
      slider.value = String(clamped);
      numInput.value = String(clamped);
      const add = Math.max(0, clamped - myStreetBet);
      metaNote.textContent = `需追加 ${add} 筹码`;
      confirmBtn.textContent = clamped === act.max_raise_to ? `确认全压 ${clamped}` : `确认${verb} ${clamped}`;
      confirmBtn.className = clamped === act.max_raise_to ? "btn btn-allin btn-sm" : "btn btn-gold btn-sm";
      syncPresetHighlight(clamped);
    };

    (act.raise_presets || []).forEach((pr) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = pr.is_all_in ? "btn btn-allin btn-sm" : "btn btn-secondary btn-sm";
      b.textContent = `${pr.label} ${pr.target}`;
      b.setAttribute("aria-pressed", "false");
      b.addEventListener("click", () => updateVal(pr.target));
      presetRow.appendChild(b);
      presetBtns.push({ btn: b, target: pr.target });
    });

    const sliderRow = document.createElement("div");
    sliderRow.className = "raise-slider-row";
    sliderRow.appendChild(slider);
    sliderRow.appendChild(numInput);
    slider.addEventListener("input", () => updateVal(slider.value));
    numInput.addEventListener("input", () => {
      const val = Number(numInput.value);
      if (Number.isFinite(val) && val >= act.min_raise_to && val <= act.max_raise_to) {
        slider.value = String(val);
        metaNote.textContent = `需追加 ${Math.max(0, val - myStreetBet)} 筹码`;
        confirmBtn.textContent = val === act.max_raise_to ? `确认全压 ${val}` : `确认${verb} ${val}`;
        confirmBtn.className = val === act.max_raise_to ? "btn btn-allin btn-sm" : "btn btn-gold btn-sm";
        syncPresetHighlight(Math.round(val));
      } else {
        syncPresetHighlight(null);
      }
    });

    const confirmRow = document.createElement("div");
    confirmRow.className = "raise-confirm-row";
    confirmRow.appendChild(metaNote);
    confirmRow.appendChild(confirmBtn);
    confirmBtn.addEventListener("click", () => {
      const val = Math.max(act.min_raise_to, Math.min(act.max_raise_to, Math.round(Number(numInput.value) || act.min_raise_to)));
      sendWS({ type: "raise", target: val });
      closePopover();
    });

    els.popoverBody.appendChild(presetRow);
    els.popoverBody.appendChild(sliderRow);
    els.popoverBody.appendChild(confirmRow);
    updateVal(act.min_raise_to);
    els.popoverPanel.classList.remove("hidden");
  }

  function openAllInPopover() {
    if (!state.room) return;
    const act = state.room.my_actions;
    if (!act.can_raise) return;
    const me = state.room.players.find((p) => p.player_id === state.room.me);
    const added = Math.max(0, act.max_raise_to - (me ? me.street_bet : 0));
    state.popoverMode = "allin";
    els.popoverTitle.textContent = "🔥 确认全压 All-in";
    els.popoverBody.innerHTML = "";
    const msg = document.createElement("div");
    msg.className = "raise-meta-note";
    msg.style.fontSize = "13.5px";
    msg.style.color = "#ffe8b0";
    msg.textContent = `将投入全部剩余 ${added} 筹码（本街总额 ${act.max_raise_to}），确认吗？`;
    const row = document.createElement("div");
    row.className = "confirm-actions";
    const cancel = document.createElement("button");
    cancel.type = "button"; cancel.className = "btn btn-secondary btn-sm"; cancel.textContent = "取消";
    cancel.addEventListener("click", closePopover);
    const ok = document.createElement("button");
    ok.type = "button"; ok.className = "btn btn-allin btn-sm"; ok.textContent = "确认全压";
    ok.addEventListener("click", () => { sendWS({ type: "raise", target: act.max_raise_to }); closePopover(); });
    row.appendChild(cancel); row.appendChild(ok);
    els.popoverBody.appendChild(msg);
    els.popoverBody.appendChild(row);
    els.popoverPanel.classList.remove("hidden");
  }

  function closePopover() { els.popoverPanel.classList.add("hidden"); state.popoverMode = ""; }

  // ==================== 结算弹窗 ====================
  function openShowdownModal(room) {
    const res = room.last_result;
    if (!res) return;
    const wNames = res.winners.map((w) => w.hand_name && w.hand_name !== "未亮牌" ? `${w.name}（${w.hand_name}）` : w.name).join("、");
    els.showdownTitle.textContent = `第 ${res.hand_number || room.hand_number} 局 · 结算`;
    els.showdownSubtitle.textContent = `${wNames} 赢得底池 ${res.pot} 筹码 · ${res.reason}`;

    const board = room.community_cards || [];
    const winBest = res.winning_best_card_ids?.length ? new Set(res.winning_best_card_ids) : null;
    els.showdownBoard.classList.toggle("hidden", board.length === 0);
    if (board.length) renderCards(els.showdownBoard, board, { bestIds: winBest, dimRest: Boolean(winBest) });

    const sps = res.side_pots || [];
    els.showdownSidePots.classList.toggle("hidden", sps.length <= 1);
    els.showdownSidePots.innerHTML = sps.map((sp) => `<span class="side-pot-pill">${escapeHtml(sp.label)} ${sp.amount} → ${escapeHtml((sp.winners || []).join("/"))}</span>`).join("");

    els.showdownList.innerHTML = "";
    (res.showdown_hands || []).forEach((row) => {
      const item = document.createElement("div");
      item.className = "showdown-row" + (row.is_winner ? " is-winner" : "");
      const netStr = row.net >= 0 ? `+${row.net}` : `${row.net}`;
      const netCls = row.net >= 0 ? "pos" : "neg";
      const commentHtml = row.comment_tag ? `<span class="sd-comment-tag tone-${row.comment_tone || "muted"}">${escapeHtml(row.comment_tag)}</span>` : "";
      item.innerHTML = `
        <div class="sd-left">
          <div class="sd-name">${row.is_winner ? "👑" : ""}<span>${escapeHtml(row.name)}</span></div>
          <div class="sd-status">${escapeHtml(row.status_label)} · 投入 ${row.bet_total}</div>
        </div>
        <div class="sd-cards"></div>
        <div class="sd-right">
          <span class="sd-hand">${escapeHtml(row.hand_name)}</span>
          ${commentHtml}
          <span class="sd-net ${netCls}">${netStr}</span>
        </div>
      `;
      const cardData = row.revealed && row.cards ? row.cards : [null, null];
      const bestSet = row.best_card_ids?.length ? new Set(row.best_card_ids) : null;
      renderCards(item.querySelector(".sd-cards"), cardData, { bestIds: row.is_winner ? bestSet : null });
      els.showdownList.appendChild(item);
    });

    const amHost = room.host_id === room.me;
    els.btnShowdownReveal.classList.toggle("hidden", !room.my_actions.can_show_cards);
    els.btnShowdownNext.classList.toggle("hidden", !amHost);
    els.btnShowdownNext.disabled = !room.my_actions.can_start;
    els.showdownModal.classList.remove("hidden");
  }
  function closeShowdownModal() { els.showdownModal.classList.add("hidden"); }

  // ==================== 行动历史 / 房主管理 / 账单 / 借贷 ====================
  function openPlayerHistoryModal(player) {
    els.infoModalTitle.textContent = `${player.name} · 本局行动历史`;
    els.infoModalBody.innerHTML = "";
    const history = player.action_history || [];
    if (!history.length) {
      els.infoModalBody.innerHTML = `<div class="empty-hint">本局暂无行动记录</div>`;
    } else {
      const grouped = new Map();
      history.forEach((h) => {
        const key = h.street_name || h.street || "翻牌前";
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(h);
      });
      grouped.forEach((items, label) => {
        const box = document.createElement("div");
        box.className = "history-round-group";
        box.innerHTML = `<div class="history-round-title">${escapeHtml(label)}</div><div class="history-items">${items.map((it) => `<span class="history-chip">${escapeHtml(it.label)}</span>`).join("")}</div>`;
        els.infoModalBody.appendChild(box);
      });
    }
    const room = state.room;
    if (room && room.host_id === room.me && player.player_id !== room.me) {
      const hostBox = document.createElement("div");
      hostBox.className = "info-host-actions";
      if (!player.is_bot) {
        const tb = document.createElement("button");
        tb.type = "button"; tb.className = "btn btn-secondary btn-sm"; tb.textContent = "👑 转让房主";
        tb.addEventListener("click", () => { sendWS({ type: "transfer_host", target_id: player.player_id }); closeInfoModal(); });
        hostBox.appendChild(tb);
      }
      const canKick = player.is_bot ? room.status !== "playing" : (room.status !== "playing" || !player.connected);
      if (canKick) {
        const kb = document.createElement("button");
        kb.type = "button"; kb.className = "btn btn-danger btn-sm";
        kb.textContent = player.is_bot ? "移除机器人" : (player.connected ? "移出房间" : "踢出离线玩家");
        kb.addEventListener("click", () => { sendWS({ type: "kick_player", target_id: player.player_id }); closeInfoModal(); });
        hostBox.appendChild(kb);
      }
      if (hostBox.children.length) els.infoModalBody.appendChild(hostBox);
    }
    els.infoModal.classList.remove("hidden");
  }
  function closeInfoModal() { els.infoModal.classList.add("hidden"); }

  function openLeaveModal() {
    els.leaveModalMsg.textContent = (state.room && state.room.status === "playing") ? "对局进行中，退出将视为弃牌。" : "确定退出房间并返回大厅吗？";
    els.leaveModal.classList.remove("hidden");
  }
  function closeLeaveModal() { els.leaveModal.classList.add("hidden"); }

  function renderLedger(room) {
    const ledger = room.ledger;
    if (!ledger) return;
    const grantNote = ledger.grant_count > 0 ? `房主发放 ${ledger.grant_count} 次（每人 +${ledger.grant_total_per_player}）` : "未发放筹码";
    els.ledgerSummary.innerHTML = `<span class="ledger-stat-pill">局数<strong>${ledger.hand_number}</strong></span><span class="ledger-stat-pill">初始筹码<strong>${room.config.starting_chips}</strong></span><span class="ledger-stat-pill">${grantNote}</span>`;

    const titlesByPid = new Map();
    (ledger.titles || []).forEach((t) => {
      if (!titlesByPid.has(t.player_id)) titlesByPid.set(t.player_id, []);
      titlesByPid.get(t.player_id).push(t);
    });
    els.ledgerTableBody.innerHTML = "";
    (ledger.players || []).forEach((r) => {
      const tr = document.createElement("tr");
      const netCls = r.net > 0 ? "ledger-net-pos" : (r.net < 0 ? "ledger-net-neg" : "ledger-net-zero");
      const tag = r.is_left ? " (已离场)" : (r.is_bot ? " [AI]" : "");
      const tHtml = (titlesByPid.get(r.player_id) || []).map((t) => `<span class="ledger-name-title" title="${escapeHtml(t.detail || "")}">${escapeHtml(t.badge)}</span>`).join("");
      const loan = (r.borrowed_total || r.lent_total) ? `借${r.borrowed_total}/出${r.lent_total}` : "-";
      tr.innerHTML = `<td><strong>${escapeHtml(r.name)}</strong><span style="color:#96b2a6;font-size:11px;">${tag}</span>${tHtml ? `<span class="ledger-name-titles">${tHtml}</span>` : ""}</td><td>${r.chips}</td><td>${r.total_in}</td><td>${loan}</td><td class="${netCls}">${r.net > 0 ? "+" + r.net : r.net}</td><td>${r.hands_won}/${r.hands_played}</td>`;
      els.ledgerTableBody.appendChild(tr);
    });

    const prevInput = els.ledgerIousList.querySelector(".iou-repay-input");
    const hadRepayFocus = Boolean(prevInput && prevInput === document.activeElement);
    const ious = ledger.ious || [];
    els.ledgerIousSection.classList.toggle("hidden", ious.length === 0);
    els.ledgerIousList.innerHTML = "";
    const meRow = room.players.find((p) => p.player_id === room.me);
    ious.forEach((iou) => {
      const row = document.createElement("div"); row.className = "iou-row";
      const left = document.createElement("span"); left.innerHTML = `<strong>${escapeHtml(iou.from_name)}</strong> 欠 <strong>${escapeHtml(iou.to_name)}</strong>`;
      const right = document.createElement("div"); right.className = "iou-actions";
      const amt = document.createElement("span"); amt.className = "iou-amount"; amt.textContent = `${iou.amount} 筹码`;
      right.appendChild(amt);
      if (room.me === iou.from_id && room.status !== "playing" && meRow && meRow.chips > 0) {
        const key = `${iou.from_id}:${iou.to_id}`;
        const isEditing = Boolean(state.repayDraft && state.repayDraft.key === key);
        const btn = document.createElement("button"); btn.type = "button"; btn.className = "iou-btn primary";
        btn.textContent = isEditing ? "收起" : "💰 还钱";
        btn.addEventListener("click", () => {
          if (state.repayDraft && state.repayDraft.key === key) state.repayDraft = null;
          else state.repayDraft = { key, value: String(Math.min(meRow.chips, iou.amount)), focus: true };
          renderLedger(state.room || room);
        });
        right.appendChild(btn);
      }
      row.appendChild(left); row.appendChild(right);
      if (room.me === iou.from_id && room.status !== "playing" && meRow && meRow.chips > 0) {
        const key = `${iou.from_id}:${iou.to_id}`;
        if (state.repayDraft && state.repayDraft.key === key) {
          const maxPay = Math.min(meRow.chips, iou.amount);
          const curRaw = Number(state.repayDraft.value);
          const initVal = Number.isFinite(curRaw) && curRaw >= 1 ? Math.min(maxPay, Math.round(curRaw)) : maxPay;
          state.repayDraft.value = String(initVal);

          const panel = document.createElement("div"); panel.className = "iou-repay-panel";
          const meta = document.createElement("div"); meta.className = "iou-repay-meta";
          meta.textContent = `输入还款金额（1 ~ ${maxPay}，欠款 ${iou.amount}，持有 ${meRow.chips}）`;

          const presets = document.createElement("div"); presets.className = "iou-repay-presets";
          const controls = document.createElement("div"); controls.className = "iou-repay-controls";
          const input = document.createElement("input");
          input.type = "number"; input.className = "iou-repay-input";
          input.min = "1"; input.max = String(maxPay); input.step = "1"; input.value = String(initVal);

          const confirmBtn = document.createElement("button"); confirmBtn.type = "button"; confirmBtn.className = "iou-btn primary";
          const syncConfirm = () => {
            const v = Math.round(Number(input.value) || 0);
            confirmBtn.textContent = v >= 1 && v <= maxPay ? (v >= iou.amount ? `确认还清 ${v}` : `确认还款 ${v}`) : "确认还款";
          };
          syncConfirm();

          const seen = new Set();
          [
            { label: "¼", val: Math.max(1, Math.round(maxPay * 0.25)) },
            { label: "½", val: Math.max(1, Math.round(maxPay * 0.5)) },
            { label: maxPay >= iou.amount ? "还清" : "全部筹码", val: maxPay },
          ].forEach((it) => {
            if (it.val < 1 || it.val > maxPay || seen.has(it.val)) return;
            seen.add(it.val);
            const pb = document.createElement("button"); pb.type = "button"; pb.className = "iou-repay-preset";
            pb.textContent = `${it.label} ${it.val}`;
            pb.addEventListener("click", () => { input.value = String(it.val); state.repayDraft.value = String(it.val); syncConfirm(); });
            presets.appendChild(pb);
          });

          input.addEventListener("input", () => { state.repayDraft.value = input.value; syncConfirm(); });
          const submit = () => {
            const v = Math.round(Number(input.value));
            if (!Number.isFinite(v) || v < 1 || v > maxPay) { showToast(`请输入 1 ~ ${maxPay} 之间的还款金额`, true); input.focus(); return; }
            state.repayDraft = null;
            sendWS({ type: "settle_iou", from_id: iou.from_id, to_id: iou.to_id, amount: v, mark_only: false });
          };
          input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
          confirmBtn.addEventListener("click", submit);

          const cancelBtn = document.createElement("button"); cancelBtn.type = "button"; cancelBtn.className = "iou-btn"; cancelBtn.textContent = "取消";
          cancelBtn.addEventListener("click", () => { state.repayDraft = null; renderLedger(state.room || room); });

          controls.appendChild(input); controls.appendChild(confirmBtn); controls.appendChild(cancelBtn);
          panel.appendChild(meta);
          if (presets.children.length) panel.appendChild(presets);
          panel.appendChild(controls);
          row.appendChild(panel);
          if (state.repayDraft.focus) { state.repayDraft.focus = false; setTimeout(() => { input.focus(); input.select(); }, 0); }
          else if (hadRepayFocus) { input.focus(); }
        }
      }
      els.ledgerIousList.appendChild(row);
    });

    const evs = ledger.events || [];
    els.ledgerEventsSection.classList.toggle("hidden", evs.length === 0);
    els.ledgerEventsList.innerHTML = "";
    evs.forEach((ev) => {
      const r = document.createElement("div"); r.className = "ledger-event-row";
      if (ev.kind === "grant") r.textContent = `💰 房主 ${ev.actor_name} 给全体 ${ev.recipients} 人每人发放 ${ev.amount} 筹码`;
      else if (ev.kind === "repay") r.textContent = ev.mark_only ? `✅ ${ev.actor_name} 标记已结清：${ev.from_name} → ${ev.to_name} ${ev.amount} 筹码` : `✅ ${ev.from_name} 归还 ${ev.to_name} ${ev.amount} 筹码`;
      else r.textContent = `💸 ${ev.lender_name} 借给 ${ev.borrower_name} ${ev.amount} 筹码`;
      els.ledgerEventsList.appendChild(r);
    });
  }
  function openLedgerModal() { if (!state.room) return; renderLedger(state.room); els.ledgerModal.classList.remove("hidden"); }
  function closeLedgerModal() { state.repayDraft = null; els.ledgerModal.classList.add("hidden"); }
  function openGrantModal() { els.grantModal.classList.remove("hidden"); }
  function closeGrantModal() { els.grantModal.classList.add("hidden"); }
  function openLoanModal() {
    if (!state.room) return;
    const lenders = state.room.my_actions.loan_lenders || [];
    if (!lenders.length) { showToast("暂无可借款的真人玩家", true); return; }
    state.selectedLenderId = lenders[0].player_id;
    els.loanLendersList.innerHTML = "";
    lenders.forEach((l) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "lender-option" + (l.player_id === state.selectedLenderId ? " selected" : "");
      b.innerHTML = `<span>${escapeHtml(l.name)}</span><span class="lender-chips">● ${l.chips}</span>`;
      b.addEventListener("click", () => {
        state.selectedLenderId = l.player_id;
        els.loanLendersList.querySelectorAll(".lender-option").forEach((el, i) => el.classList.toggle("selected", lenders[i].player_id === l.player_id));
      });
      els.loanLendersList.appendChild(b);
    });
    els.loanModal.classList.remove("hidden");
  }
  function closeLoanModal() { els.loanModal.classList.add("hidden"); }
  function syncIncomingLoanModal(room) {
    const list = room.pending_loans_for_me || [];
    if (!list.length || room.status === "playing") { closeLoanIncomingModal(); return; }
    const ln = list[0];
    if (state.lastNotifiedLoanId !== ln.id) { state.lastNotifiedLoanId = ln.id; sfx.loanRequest(); }
    state.activeIncomingLoanId = ln.id;
    els.loanIncomingMsg.textContent = `「${ln.borrower_name}」向你借款 ${ln.amount} 筹码，是否同意？`;
    els.loanIncomingModal.classList.remove("hidden");
  }
  function closeLoanIncomingModal() { state.activeIncomingLoanId = null; els.loanIncomingModal.classList.add("hidden"); }

  function openRoomRulesModal() {
    if (!state.room) return;
    const cfg = state.room.config;
    els.editSb.value = cfg.small_blind;
    els.editBb.value = cfg.big_blind;
    els.editAnte.value = cfg.ante;
    els.editMaxPlayers.value = cfg.max_players;
    els.editTurnTimeout.value = cfg.turn_timeout;
    els.editAutoNext.value = cfg.auto_next_seconds;
    els.editAiSpeed.value = cfg.ai_speed;
    els.roomRulesModal.classList.remove("hidden");
  }
  function closeRoomRulesModal() { els.roomRulesModal.classList.add("hidden"); }

  // ==================== 音频 UI ====================
  function syncAudioUI() {
    const track = BGM_TRACKS[sfx.trackIndex] || BGM_TRACKS[0];
    const playing = sfx.bgmEnabled && !sfx.bgmEl.paused && !sfx.userPaused;
    els.btnSound.classList.toggle("is-music-playing", playing);
    els.btnSoundLabel.textContent = (!sfx.bgmEnabled && !sfx.sfxEnabled) ? "静音" : "音效";
    els.btnLobbyAudio.classList.toggle("is-music-playing", playing);
    els.lobbyAudioLabel.textContent = (!sfx.bgmEnabled && !sfx.sfxEnabled) ? "已静音" : (playing ? track.title : "音乐 · 音效");
    els.btnBgmToggle.textContent = sfx.bgmEnabled ? "开启" : "关闭";
    els.btnBgmToggle.classList.toggle("is-on", sfx.bgmEnabled);
    els.btnSfxToggle.textContent = sfx.sfxEnabled ? "开启" : "关闭";
    els.btnSfxToggle.classList.toggle("is-on", sfx.sfxEnabled);
    els.bgmTrackSelect.value = sfx.bgmChoice;
    syncCustomSelect(els.bgmTrackSelect);
    els.bgmVolumeSlider.value = String(sfx.bgmVolume);
    els.bgmVolumeVal.textContent = `${sfx.bgmVolume}%`;
    els.sfxVolumeSlider.value = String(sfx.sfxVolume);
    els.sfxVolumeVal.textContent = `${sfx.sfxVolume}%`;
  }
  sfx.onStateChange = syncAudioUI;
  function openAudioModal() { syncAudioUI(); els.audioModal.classList.remove("hidden"); }
  function closeAudioModal() { els.audioModal.classList.add("hidden"); }

  // ==================== 后台提醒 & 老板键 ====================
  const BASE_TITLE = document.title;
  let titleTimer = null, titleFlag = false, turnAlertPending = false;
  function stopTitleBlink() {
    if (titleTimer) { clearInterval(titleTimer); titleTimer = null; }
    titleFlag = false;
    if (!bossActive) document.title = BASE_TITLE;
  }
  function syncBackgroundTurnAlert(should) {
    turnAlertPending = should;
    if (should && document.hidden && !bossActive) {
      if (!titleTimer) titleTimer = setInterval(() => { titleFlag = !titleFlag; document.title = titleFlag ? "【轮到你！】摸鱼德州" : BASE_TITLE; }, 700);
    } else stopTitleBlink();
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) stopTitleBlink();
    else if (turnAlertPending && !bossActive) syncBackgroundTurnAlert(true);
  });

  let bossActive = false, bossAutoHosting = false, bossPrevBgm = false, bossPrevSfx = true, lastEsc = 0;
  function populateBossSheet() {
    if (els.bossSheetBody.children.length > 0) return;
    const rows = [
      ["部门 / 区域", "Q3 实际(万)", "Q4 预算(万)", "差异(万)", "费用率", "环比", "状态"],
      ["华东大区", "1,284.5", "1,350.0", "65.5", "14.2%", "+5.1%", "正常"],
      ["华南大区", "962.8", "1,020.0", "57.2", "15.8%", "+6.0%", "正常"],
      ["华北大区", "845.2", "810.0", "-35.2", "17.4%", "-4.2%", "待复盘"],
      ["西南大区", "538.4", "560.0", "21.6", "13.9%", "+4.0%", "正常"],
      ["供应链物流", "412.0", "405.0", "-7.0", "9.6%", "-1.7%", "关注"],
      ["研发与运维", "620.3", "635.0", "14.7", "11.1%", "+2.4%", "正常"],
      ["市场与渠道", "318.9", "340.0", "21.1", "18.5%", "+6.6%", "正常"],
      ["客户成功部", "205.6", "210.0", "4.4", "8.4%", "+2.1%", "正常"],
      ["海外业务组", "189.4", "220.0", "30.6", "16.1%", "+16.2%", "推进中"],
      ["行政与人力", "142.8", "145.0", "2.2", "5.2%", "+1.5%", "正常"],
      ["合计", "5,519.9", "5,695.0", "175.1", "13.8%", "+3.2%", "已核对"],
    ];
    for (let r = 0; r < 22; r++) {
      const tr = document.createElement("tr");
      if (r === 0) tr.className = "is-head";
      if (r === rows.length - 1) tr.className = "is-total";
      const rn = document.createElement("td"); rn.className = "row-num"; rn.textContent = String(r + 1);
      tr.appendChild(rn);
      (rows[r] || ["", "", "", "", "", "", ""]).forEach((v, c) => {
        const td = document.createElement("td"); td.textContent = v;
        if (r > 0 && r < rows.length && c >= 1 && c <= 5) td.classList.add("num");
        if (r > 0 && c === 3 && String(v).startsWith("-")) td.classList.add("neg");
        else if (r > 0 && c === 3 && v) td.classList.add("pos");
        if (r === 5 && c === 3) td.classList.add("sel");
        tr.appendChild(td);
      });
      els.bossSheetBody.appendChild(tr);
    }
  }
  function enterBossMode() {
    if (bossActive) return;
    populateBossSheet();
    bossActive = true;
    stopTitleBlink();
    document.title = "2026_Q4_区域运营与成本核算表.xlsx - Excel";
    els.bossOverlay.classList.remove("hidden");
    bossPrevBgm = sfx.bgmEnabled && !sfx.bgmEl.paused && !sfx.userPaused;
    bossPrevSfx = sfx.sfxEnabled;
    if (bossPrevBgm) { sfx._fadeBgmTo(0, 0.08); setTimeout(() => { if (bossActive) sfx.bgmEl.pause(); }, 90); }
    if (sfx.sfxGain && sfx.ctx) sfx.sfxGain.gain.setValueAtTime(0, sfx.ctx.currentTime);
    bossAutoHosting = false;
    if (state.room) {
      const me = state.room.players.find((p) => p.player_id === state.room.me);
      if (me && !me.auto_play) { bossAutoHosting = true; sendWS({ type: "toggle_auto_play", enabled: true }); }
    }
    els.bossHostingHint.textContent = bossAutoHosting ? "已自动开启托管 · 按 Esc 返回" : "按 Esc 返回";
  }
  function exitBossMode() {
    if (!bossActive) return;
    bossActive = false;
    els.bossOverlay.classList.add("hidden");
    document.title = BASE_TITLE;
    if (sfx.sfxGain && sfx.ctx && bossPrevSfx) sfx.sfxGain.gain.setValueAtTime(sfx._computeSfxTargetGain(), sfx.ctx.currentTime);
    if (bossPrevBgm && sfx.bgmEnabled && !sfx.userPaused) sfx.bgmEl.play().then(() => sfx._fadeBgmTo(sfx._computeBgmTargetGain(), 0.35)).catch(() => {});
    if (bossAutoHosting) { bossAutoHosting = false; if (state.room) sendWS({ type: "toggle_auto_play", enabled: false }); }
  }

  // ==================== 事件绑定 ====================
  function switchTab(tab) {
    document.querySelectorAll(".tab-btn").forEach((b) => { b.classList.toggle("active", b.dataset.tab === tab); });
    $("panel-create").classList.toggle("active", tab === "create");
    $("panel-join").classList.toggle("active", tab === "join");
  }
  function getNickname() {
    const n = els.nicknameInput.value.trim();
    if (!n) { showToast("请先输入你的昵称", true); els.nicknameInput.focus(); return null; }
    state.playerName = n; writePref("dz_player_name", n); return n;
  }

  document.querySelectorAll(".tab-btn").forEach((b) => b.addEventListener("click", () => { sfx.uiClick(); switchTab(b.dataset.tab); }));
  els.btnToggleAdvanced.addEventListener("click", () => {
    const show = els.lobbyAdvancedSettings.classList.contains("hidden");
    els.lobbyAdvancedSettings.classList.toggle("hidden", !show);
    els.btnToggleAdvanced.setAttribute("aria-expanded", show ? "true" : "false");
    els.advChevron.textContent = show ? "收起 ▴" : "展开 ▾";
  });
  els.btnRandomName.addEventListener("click", rollRandomNickname);
  els.btnCreateRoom.addEventListener("click", () => {
    const name = getNickname(); if (!name) return;
    const [sb, bb] = els.cfgBlinds.value.split("/").map(Number);
    sendWS({
      type: "create_room", name, player_id: state.playerId || undefined,
      config: {
        small_blind: sb || 10, big_blind: bb || 20,
        ante: Number(els.cfgAnte.value || 0),
        starting_chips: Number(els.cfgChips.value || 2000),
        max_players: Number(els.cfgMaxPlayers.value || 6),
        turn_timeout: Number(els.cfgTurnTimeout.value || 30),
        auto_next_seconds: Number(els.cfgAutoNext.value || 30),
        ai_speed: els.cfgAiSpeed.value,
      },
    });
  });
  els.btnJoinRoom.addEventListener("click", () => {
    const name = getNickname(); if (!name) return;
    const code = els.roomCodeInput.value.trim().toUpperCase();
    if (code.length < 4) { showToast("请输入正确的房间号", true); return; }
    sendWS({ type: "join_room", room_code: code, name, player_id: state.playerId || undefined });
  });
  els.roomCodeInput.addEventListener("keydown", (e) => { if (e.key === "Enter") els.btnJoinRoom.click(); });

  els.btnCopyCode.addEventListener("click", () => { if (state.roomCode) copyText(state.roomCode, `已复制房间号：${state.roomCode}`); });
  els.btnCopyLink.addEventListener("click", () => { if (state.roomCode) copyText(`${location.origin}/?room=${state.roomCode}`, "已复制邀请链接"); });
  els.inGameAiSpeed.addEventListener("change", () => sendWS({ type: "set_ai_speed", speed: els.inGameAiSpeed.value }));
  els.btnLedger.addEventListener("click", openLedgerModal);
  els.btnEditRules.addEventListener("click", openRoomRulesModal);
  els.btnAutoPlay.addEventListener("click", () => sendWS({ type: "toggle_auto_play" }));
  els.btnBossKey.addEventListener("click", enterBossMode);
  els.btnExitBoss.addEventListener("click", exitBossMode);
  els.btnSound.addEventListener("click", openAudioModal);
  els.btnLobbyAudio.addEventListener("click", openAudioModal);
  els.btnCloseAudio.addEventListener("click", closeAudioModal);
  els.audioModal.querySelector(".modal-backdrop").addEventListener("click", closeAudioModal);
  els.btnBgmToggle.addEventListener("click", () => sfx.setBgmEnabled(!sfx.bgmEnabled));
  els.btnSfxToggle.addEventListener("click", () => { sfx.setSfxEnabled(!sfx.sfxEnabled); if (sfx.sfxEnabled) sfx.uiClick(); });
  els.bgmTrackSelect.addEventListener("change", () => {
    const val = els.bgmTrackSelect.value;
    sfx.bgmChoice = val; writePref("dz_bgm_choice", val);
    if (!sfx.bgmEnabled) sfx.setBgmEnabled(true);
    sfx.userPaused = false;
    if (val === "shuffle") { sfx.playMode = "shuffle"; sfx.selectTrack(sfx._pickNextIndex(1), true); }
    else { sfx.playMode = "single"; sfx.selectTrack(Number(val), true); }
  });
  els.bgmVolumeSlider.addEventListener("input", () => sfx.setBgmVolume(els.bgmVolumeSlider.value));
  els.sfxVolumeSlider.addEventListener("input", () => sfx.setSfxVolume(els.sfxVolumeSlider.value));

  const closeMobileMore = () => { els.mobileMoreMenu.classList.add("hidden"); };
  els.btnMobileMore.addEventListener("click", (e) => { e.stopPropagation(); els.mobileMoreMenu.classList.toggle("hidden"); });
  document.addEventListener("click", (e) => { if (!els.mobileMoreMenu.contains(e.target)) closeMobileMore(); closeAllCustomSelects(); });
  els.mBtnCopyLink.addEventListener("click", () => { closeMobileMore(); els.btnCopyLink.click(); });
  els.mBtnLedger.addEventListener("click", () => { closeMobileMore(); openLedgerModal(); });
  els.mBtnEditRules.addEventListener("click", () => { closeMobileMore(); openRoomRulesModal(); });
  els.mBtnAutoPlay.addEventListener("click", () => { closeMobileMore(); sendWS({ type: "toggle_auto_play" }); });
  els.mBtnBossKey.addEventListener("click", () => { closeMobileMore(); enterBossMode(); });
  els.mAiSpeed.addEventListener("change", () => { sendWS({ type: "set_ai_speed", speed: els.mAiSpeed.value }); closeMobileMore(); });
  els.mBtnSound.addEventListener("click", () => { closeMobileMore(); openAudioModal(); });
  els.mBtnRules.addEventListener("click", () => { closeMobileMore(); els.rulesModal.classList.remove("hidden"); });
  els.mBtnLeave.addEventListener("click", () => { closeMobileMore(); openLeaveModal(); });

  els.btnToggleLog.addEventListener("click", () => { closeMobileMore(); els.sidePanel.classList.toggle("open"); });
  els.btnCloseSide.addEventListener("click", () => els.sidePanel.classList.remove("open"));
  els.btnLeave.addEventListener("click", openLeaveModal);
  els.btnCancelLeave.addEventListener("click", closeLeaveModal);
  els.btnCancelLeaveX.addEventListener("click", closeLeaveModal);
  els.leaveModal.querySelector(".modal-backdrop").addEventListener("click", closeLeaveModal);
  els.btnConfirmLeave.addEventListener("click", () => { closeLeaveModal(); sendWS({ type: "leave_room" }); });

  els.myInfoRow.addEventListener("click", () => {
    const me = state.room?.players.find((p) => p.player_id === state.room.me);
    if (me) openPlayerHistoryModal(me);
  });
  els.btnCloseInfo.addEventListener("click", closeInfoModal);
  els.infoModal.querySelector(".modal-backdrop").addEventListener("click", closeInfoModal);

  els.btnStartHand.addEventListener("click", () => sendWS({ type: "start_hand" }));
  els.btnPauseAuto.addEventListener("click", () => sendWS({ type: "pause_auto_next" }));
  els.btnRequestPause.addEventListener("click", () => { sendWS({ type: "request_pause_auto_next" }); showToast("已向房主发送暂停请求"); });
  els.btnShowCards.addEventListener("click", () => sendWS({ type: "show_cards" }));
  els.btnShowdownReveal.addEventListener("click", () => sendWS({ type: "show_cards" }));
  els.btnReady.addEventListener("click", () => { sfx.readyToggle(!state.room?.my_actions?.is_ready); sendWS({ type: "toggle_ready" }); });
  els.btnAddBot.addEventListener("click", () => sendWS({ type: "add_bot" }));
  els.btnGrantChips.addEventListener("click", openGrantModal);
  els.btnBorrowChips.addEventListener("click", openLoanModal);
  els.btnShowLastReveal.addEventListener("click", () => { if (state.room?.last_result) openShowdownModal(state.room); });
  els.resultBanner.addEventListener("click", () => { if (state.room?.last_result) openShowdownModal(state.room); });

  els.btnFold.addEventListener("click", () => sendWS({ type: "fold" }));
  els.btnCheckCall.addEventListener("click", () => {
    if (!state.room) return;
    sendWS({ type: state.room.my_actions.can_check ? "check" : "call" });
  });
  els.btnRaise.addEventListener("click", openRaisePopover);
  els.btnAllIn.addEventListener("click", openAllInPopover);
  els.popoverClose.addEventListener("click", closePopover);

  els.btnShowdownNext.addEventListener("click", () => { closeShowdownModal(); sendWS({ type: "start_hand" }); });
  els.btnCloseShowdown.addEventListener("click", closeShowdownModal);
  els.showdownModal.querySelector(".modal-backdrop").addEventListener("click", closeShowdownModal);

  els.btnCloseLedger.addEventListener("click", closeLedgerModal);
  els.ledgerModal.querySelector(".modal-backdrop").addEventListener("click", closeLedgerModal);
  els.btnCloseGrant.addEventListener("click", closeGrantModal);
  els.btnCancelGrant.addEventListener("click", closeGrantModal);
  els.grantModal.querySelector(".modal-backdrop").addEventListener("click", closeGrantModal);
  document.querySelectorAll(".grant-preset-btn").forEach((b) => b.addEventListener("click", () => { els.grantAmountInput.value = b.dataset.amount; }));
  els.btnConfirmGrant.addEventListener("click", () => { sendWS({ type: "host_grant_chips", amount: Number(els.grantAmountInput.value) }); closeGrantModal(); });

  els.btnCloseLoan.addEventListener("click", closeLoanModal);
  els.btnCancelLoan.addEventListener("click", closeLoanModal);
  els.loanModal.querySelector(".modal-backdrop").addEventListener("click", closeLoanModal);
  document.querySelectorAll(".loan-preset-btn").forEach((b) => b.addEventListener("click", () => { els.loanAmountInput.value = b.dataset.amount; }));
  els.btnConfirmLoan.addEventListener("click", () => {
    if (!state.selectedLenderId) return;
    sendWS({ type: "request_loan", lender_id: state.selectedLenderId, amount: Number(els.loanAmountInput.value) });
    closeLoanModal();
  });
  els.btnRejectLoan.addEventListener("click", () => { sfx.loanReject(); if (state.activeIncomingLoanId) sendWS({ type: "respond_loan", loan_id: state.activeIncomingLoanId, accept: false }); closeLoanIncomingModal(); });
  els.btnAcceptLoan.addEventListener("click", () => { if (state.activeIncomingLoanId) sendWS({ type: "respond_loan", loan_id: state.activeIncomingLoanId, accept: true }); closeLoanIncomingModal(); });

  els.btnCloseRoomRules.addEventListener("click", closeRoomRulesModal);
  els.btnCancelRoomRules.addEventListener("click", closeRoomRulesModal);
  els.roomRulesModal.querySelector(".modal-backdrop").addEventListener("click", closeRoomRulesModal);
  els.btnSaveRoomRules.addEventListener("click", () => {
    sendWS({
      type: "update_rules",
      config: {
        small_blind: Number(els.editSb.value),
        big_blind: Number(els.editBb.value),
        ante: Number(els.editAnte.value),
        max_players: Number(els.editMaxPlayers.value),
        turn_timeout: Number(els.editTurnTimeout.value),
        auto_next_seconds: Number(els.editAutoNext.value),
        ai_speed: els.editAiSpeed.value,
      },
    });
    closeRoomRulesModal();
  });

  const openRules = () => els.rulesModal.classList.remove("hidden");
  const closeRules = () => els.rulesModal.classList.add("hidden");
  els.btnLobbyRules.addEventListener("click", openRules);
  els.btnRules.addEventListener("click", openRules);
  els.btnCloseRules.addEventListener("click", closeRules);
  els.rulesModal.querySelector(".modal-backdrop").addEventListener("click", closeRules);

  document.querySelectorAll(".quick-pill").forEach((p) => p.addEventListener("click", () => { sfx.uiClick(); sendWS({ type: "chat", text: p.dataset.chat }); }));
  els.chatForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const t = els.chatInput.value.trim(); if (!t) return;
    sendWS({ type: "chat", text: t }); els.chatInput.value = "";
  });

  // ==================== 键盘快捷键 ====================
  document.addEventListener("keydown", (e) => {
    if (bossActive) { if (e.key === "Escape") exitBossMode(); return; }
    if (e.key === "Escape") {
      if (!els.audioModal.classList.contains("hidden")) return closeAudioModal();
      if (!els.roomRulesModal.classList.contains("hidden")) return closeRoomRulesModal();
      if (!els.ledgerModal.classList.contains("hidden")) return closeLedgerModal();
      if (!els.rulesModal.classList.contains("hidden")) return closeRules();
      if (!els.infoModal.classList.contains("hidden")) return closeInfoModal();
      if (!els.popoverPanel.classList.contains("hidden")) return closePopover();
      const now = Date.now();
      if (now - lastEsc < 450) { lastEsc = 0; enterBossMode(); } else lastEsc = now;
      return;
    }
    const tag = e.target?.tagName?.toUpperCase() || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable) return;
    if (e.ctrlKey || e.metaKey || e.altKey || !state.room) return;
    const k = e.key.toLowerCase();
    if (state.room.status === "showdown" && k === "s" && !els.btnShowCards.classList.contains("hidden")) {
      els.btnShowCards.click(); return;
    }
    if (state.room.status !== "playing") return;
    if (k === "f" && !els.btnFold.disabled) els.btnFold.click();
    else if ((k === "c" || k === " ") && !els.btnCheckCall.disabled) { e.preventDefault(); els.btnCheckCall.click(); }
    else if (k === "r" && !els.btnRaise.disabled) els.btnRaise.click();
    else if (k === "a" && !els.btnAllIn.disabled) els.btnAllIn.click();
  });

  window.addEventListener("resize", () => { if (state.room) layoutOpponentSeats(); });

  // ==================== 启动 ====================
  enhanceCustomSelect(els.cfgBlinds);
  enhanceCustomSelect(els.cfgAnte, { alignRight: true });
  enhanceCustomSelect(els.cfgChips);
  enhanceCustomSelect(els.cfgMaxPlayers, { alignRight: true });
  enhanceCustomSelect(els.cfgTurnTimeout);
  enhanceCustomSelect(els.cfgAutoNext, { alignRight: true });
  enhanceCustomSelect(els.cfgAiSpeed);
  enhanceCustomSelect(els.inGameAiSpeed, { compact: true });
  enhanceCustomSelect(els.mAiSpeed, { pills: true });
  enhanceCustomSelect(els.bgmTrackSelect);

  if (state.playerName) els.nicknameInput.value = state.playerName;
  const urlRoom = new URLSearchParams(location.search).get("room");
  if (urlRoom && !state.roomCode) { els.roomCodeInput.value = urlRoom.toUpperCase(); switchTab("join"); }

  const removeUnlock = () => {
    ["pointerdown", "touchend", "click", "keydown"].forEach((ev) => document.removeEventListener(ev, firstUnlock, true));
  };
  const firstUnlock = (e) => {
    if (e.target?.closest?.("#btn-bgm-toggle")) { sfx.userUnlocked = true; removeUnlock(); return; }
    if (!sfx.bgmEnabled || sfx.userPaused) { removeUnlock(); return; }
    sfx.unlockAndAutoStart(false).then((ok) => { if (ok) removeUnlock(); });
  };
  ["pointerdown", "touchend", "click", "keydown"].forEach((ev) => document.addEventListener(ev, firstUnlock, true));
  sfx.unlockAndAutoStart(true).then((ok) => { if (ok) removeUnlock(); });

  // ==================== 手柄支持（动态监测 / 按键提示 / 鼠标点击退出） ====================
  const gp = {
    active: false,
    family: "xbox",
    rafId: null,
    prevButtons: new Map(),
    dirRepeatAt: 0,
    lastHintAt: 0,
    presetIdx: 0,
    lastPopVisible: false,
    hintEls: [],
  };

  const GP_GLYPHS = {
    xbox: {
      a: ["A", "a"], b: ["B", "b"], x: ["X", "x"], y: ["Y", "y"],
      lb: ["LB", "sys"], rb: ["RB", "sys"], lt: ["LT", "sys"], rt: ["RT", "sys"],
      view: ["View", "sys"], menu: ["Menu", "sys"],
    },
    ps: {
      a: ["×", "ps-a"], b: ["○", "ps-b"], x: ["□", "ps-x"], y: ["△", "ps-y"],
      lb: ["L1", "sys"], rb: ["R1", "sys"], lt: ["L2", "sys"], rt: ["R2", "sys"],
      view: ["Share", "sys"], menu: ["Opt", "sys"],
    },
  };

  function gpDetectFamily(id) {
    const s = id || "";
    if (/xbox|xinput|\b045e\b/i.test(s)) return "xbox";
    return /dualshock|dualsense|playstation|sony|\b054c\b/i.test(s) ? "ps" : "xbox";
  }

  function gpIsVisible(el) {
    return Boolean(el && !el.classList.contains("hidden") && el.getClientRects().length > 0);
  }

  function gpSafeClick(el) {
    if (!gpIsVisible(el) || el.disabled) return false;
    el.click();
    return true;
  }

  function gpClearHints() {
    gp.hintEls.forEach((el) => {
      el.removeAttribute("data-gp-hint");
      el.removeAttribute("data-gp-tone");
      el.removeAttribute("data-gp-pos");
      el.classList.remove("gp-focused");
    });
    gp.hintEls = [];
  }

  function gpMarkHint(el, key, { corner = false, focus = false } = {}) {
    if (!el || !gpIsVisible(el)) return;
    const [label, tone] = (GP_GLYPHS[gp.family] || GP_GLYPHS.xbox)[key] || [key.toUpperCase(), "sys"];
    el.setAttribute("data-gp-hint", label);
    el.setAttribute("data-gp-tone", tone);
    if (corner) el.setAttribute("data-gp-pos", "corner");
    else el.removeAttribute("data-gp-pos");
    if (focus) el.classList.add("gp-focused");
    else el.classList.remove("gp-focused");
    gp.hintEls.push(el);
  }

  function gpTopModal() {
    const list = [
      [els.leaveModal, closeLeaveModal],
      [els.loanIncomingModal, closeLoanIncomingModal],
      [els.showdownModal, closeShowdownModal],
      [els.audioModal, closeAudioModal],
      [els.roomRulesModal, closeRoomRulesModal],
      [els.grantModal, closeGrantModal],
      [els.loanModal, closeLoanModal],
      [els.ledgerModal, closeLedgerModal],
      [els.rulesModal, closeRules],
      [els.infoModal, closeInfoModal],
    ];
    for (const [el, closer] of list) {
      if (el && !el.classList.contains("hidden")) return { el, closer };
    }
    return null;
  }

  function refreshGamepadHints() {
    gpClearHints();
    if (!gp.active) return;

    if (bossActive) {
      gpMarkHint(els.btnExitBoss, "b");
      return;
    }

    const modal = gpTopModal();
    if (modal) {
      const m = modal.el;
      if (m === els.leaveModal) {
        gpMarkHint(els.btnConfirmLeave, "a");
        gpMarkHint(els.btnCancelLeave, "b");
      } else if (m === els.loanIncomingModal) {
        gpMarkHint(els.btnAcceptLoan, "a");
        gpMarkHint(els.btnRejectLoan, "b");
      } else if (m === els.showdownModal) {
        if (gpIsVisible(els.btnShowdownNext)) gpMarkHint(els.btnShowdownNext, "a");
        if (gpIsVisible(els.btnShowdownReveal)) gpMarkHint(els.btnShowdownReveal, "x");
        gpMarkHint(els.btnCloseShowdown, "b");
      } else {
        const closeBtn = m.querySelector("#btn-close-audio, #btn-close-room-rules, #btn-close-grant, #btn-close-loan, #btn-close-ledger, #btn-close-rules, #btn-close-info");
        gpMarkHint(closeBtn, "b");
      }
      return;
    }

    if (els.tableView.classList.contains("hidden")) {
      const activeTab = document.querySelector(".tab-btn.active")?.dataset.tab || "create";
      gpMarkHint(els.btnRandomName, "x", { corner: true });
      const tabs = document.querySelectorAll(".tab-btn");
      if (tabs[0]) gpMarkHint(tabs[0], "lb");
      if (tabs[1]) gpMarkHint(tabs[1], "rb");
      if (activeTab === "join") {
        gpMarkHint(els.btnJoinRoom, "a");
      } else {
        const advLeft = els.btnToggleAdvanced?.querySelector(".adv-toggle-left");
        gpMarkHint(advLeft, "y");
        gpMarkHint(els.btnCreateRoom, "a");
      }
      gpMarkHint(els.btnLobbyAudio, "lt");
      gpMarkHint(els.btnLobbyRules, "rt");
      return;
    }

    if (gpIsVisible(els.popoverPanel)) {
      if (state.popoverMode === "allin") {
        gpMarkHint(els.popoverBody.querySelector(".confirm-actions .btn-allin"), "a");
        gpMarkHint(els.popoverBody.querySelector(".confirm-actions .btn-secondary"), "b");
      } else {
        const presets = Array.from(els.popoverBody.querySelectorAll(".raise-presets-row button"));
        if (presets.length) {
          gpMarkHint(presets[0], "lb");
          if (presets.length > 1) gpMarkHint(presets[presets.length - 1], "rb");
        }
        gpMarkHint(els.popoverBody.querySelector(".raise-confirm-row button"), "a");
        gpMarkHint(els.popoverClose, "b");
      }
      return;
    }

    gpMarkHint(els.btnLedger, "lt");
    gpMarkHint(els.btnRules, "rt");
    gpMarkHint(els.btnAutoPlay, "view");
    gpMarkHint(els.btnSound, "menu");
    gpMarkHint(els.btnLeave, "lb");

    if (state.room && state.room.status === "playing") {
      gpMarkHint(els.btnFold, "b");
      gpMarkHint(els.btnCheckCall, "a");
      gpMarkHint(els.btnRaise, "y");
      gpMarkHint(els.btnAllIn, "x");
    } else {
      if (gpIsVisible(els.btnStartHand)) gpMarkHint(els.btnStartHand, "a");
      else if (gpIsVisible(els.btnReady)) gpMarkHint(els.btnReady, "a");
      if (gpIsVisible(els.btnPauseAuto)) gpMarkHint(els.btnPauseAuto, "b");
      else if (gpIsVisible(els.btnRequestPause)) gpMarkHint(els.btnRequestPause, "b");
      if (gpIsVisible(els.btnShowCards)) gpMarkHint(els.btnShowCards, "x");
      else gpMarkHint(els.btnShowLastReveal, "x");
      gpMarkHint(els.btnAddBot, "y");
    }
  }

  function enterGamepadMode(family) {
    const wasActive = gp.active;
    gp.family = family || gp.family;
    gp.active = true;
    document.body.classList.add("gamepad-mode");
    refreshGamepadHints();
    if (!wasActive) {
      showToast("已进入手柄模式（点击鼠标任意位置退出）");
    }
  }

  function exitGamepadMode() {
    if (!gp.active) return;
    gp.active = false;
    gp.presetIdx = 0;
    document.body.classList.remove("gamepad-mode");
    gpClearHints();
  }

  function gpScrollModal(modalEl, deltaY) {
    const target = modalEl.querySelector(".ledger-body, .rules-body, .info-modal-body, .showdown-list, .modal-content, .showdown-card");
    if (target) target.scrollBy({ top: deltaY, behavior: "smooth" });
  }

  function gpStepRaiseSlider(dir) {
    const slider = els.popoverBody.querySelector(".raise-range");
    if (!slider) return;
    const min = Number(slider.min) || 0;
    const max = Number(slider.max) || min;
    const step = Number(slider.step) || 1;
    const next = Math.max(min, Math.min(max, Number(slider.value) + dir * step));
    slider.value = String(next);
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function gpCycleRaisePreset(dir) {
    const presets = Array.from(els.popoverBody.querySelectorAll(".raise-presets-row button"));
    if (!presets.length) return;
    gp.presetIdx = (gp.presetIdx + dir + presets.length) % presets.length;
    presets[gp.presetIdx].click();
    presets.forEach((b, i) => b.classList.toggle("gp-focused", i === gp.presetIdx));
  }

  function gpHandleDirection(dx, dy) {
    if (bossActive) return;
    const modal = gpTopModal();
    if (modal) {
      if (dy !== 0) gpScrollModal(modal.el, dy * 160);
      return;
    }
    if (els.tableView.classList.contains("hidden")) {
      if (dx !== 0) switchTab(dx < 0 ? "create" : "join");
      return;
    }
    if (gpIsVisible(els.popoverPanel) && state.popoverMode === "raise" && dx !== 0) {
      gpStepRaiseSlider(dx);
    }
  }

  function gpHandleButton(idx) {
    if (bossActive) {
      if (idx === 1 || idx === 8) exitBossMode();
      return;
    }

    const modal = gpTopModal();
    if (modal) {
      const m = modal.el;
      if (m === els.leaveModal) {
        if (idx === 0) gpSafeClick(els.btnConfirmLeave);
        else if (idx === 1) gpSafeClick(els.btnCancelLeave);
      } else if (m === els.loanIncomingModal) {
        if (idx === 0) gpSafeClick(els.btnAcceptLoan);
        else if (idx === 1) gpSafeClick(els.btnRejectLoan);
      } else if (m === els.showdownModal) {
        if (idx === 0) gpSafeClick(els.btnShowdownNext);
        else if (idx === 2) gpSafeClick(els.btnShowdownReveal);
        else if (idx === 1) gpSafeClick(els.btnCloseShowdown);
      } else if (idx === 1) {
        modal.closer();
      }
      return;
    }

    if (els.tableView.classList.contains("hidden")) {
      const activeTab = document.querySelector(".tab-btn.active")?.dataset.tab || "create";
      if (idx === 0) gpSafeClick(activeTab === "join" ? els.btnJoinRoom : els.btnCreateRoom);
      else if (idx === 2) gpSafeClick(els.btnRandomName);
      else if (idx === 3 && activeTab === "create") gpSafeClick(els.btnToggleAdvanced);
      else if (idx === 4) switchTab("create");
      else if (idx === 5) switchTab("join");
      else if (idx === 6) gpSafeClick(els.btnLobbyAudio);
      else if (idx === 7) gpSafeClick(els.btnLobbyRules);
      return;
    }

    if (gpIsVisible(els.popoverPanel)) {
      if (idx === 1) { closePopover(); return; }
      if (state.popoverMode === "allin") {
        if (idx === 0) gpSafeClick(els.popoverBody.querySelector(".confirm-actions .btn-allin"));
      } else {
        if (idx === 4) gpCycleRaisePreset(-1);
        else if (idx === 5) gpCycleRaisePreset(1);
        else if (idx === 3) {
          const allInPreset = els.popoverBody.querySelector(".raise-presets-row .btn-allin");
          if (allInPreset) allInPreset.click();
          else {
            const slider = els.popoverBody.querySelector(".raise-range");
            if (slider) { slider.value = slider.max; slider.dispatchEvent(new Event("input", { bubbles: true })); }
          }
        } else if (idx === 0) {
          gpSafeClick(els.popoverBody.querySelector(".raise-confirm-row button"));
        }
      }
      return;
    }

    if (idx === 4) { gpSafeClick(els.btnLeave); return; }
    if (idx === 6) { gpSafeClick(els.btnLedger); return; }
    if (idx === 7) { gpSafeClick(els.btnRules); return; }
    if (idx === 8) { gpSafeClick(els.btnAutoPlay); return; }
    if (idx === 9) { gpSafeClick(els.btnSound); return; }

    if (state.room && state.room.status === "playing") {
      if (idx === 0) gpSafeClick(els.btnCheckCall);
      else if (idx === 1) gpSafeClick(els.btnFold);
      else if (idx === 2) gpSafeClick(els.btnAllIn);
      else if (idx === 3) gpSafeClick(els.btnRaise);
    } else {
      if (idx === 0) {
        if (!gpSafeClick(els.btnStartHand)) gpSafeClick(els.btnReady);
      } else if (idx === 1) {
        if (!gpSafeClick(els.btnPauseAuto)) gpSafeClick(els.btnRequestPause);
      } else if (idx === 2) {
        if (!gpSafeClick(els.btnShowCards)) gpSafeClick(els.btnShowLastReveal);
      } else if (idx === 3) {
        gpSafeClick(els.btnAddBot);
      }
    }
  }

  function pollGamepads(now) {
    if (!navigator.getGamepads) { gp.rafId = null; return; }
    const pads = Array.from(navigator.getGamepads()).filter(Boolean);
    if (!pads.length) {
      gp.rafId = null;
      return;
    }

    const popVis = gpIsVisible(els.popoverPanel);
    if (popVis && !gp.lastPopVisible) gp.presetIdx = 0;
    gp.lastPopVisible = popVis;

    let anyJustPressed = false;
    let wakeConsumed = false;

    for (const pad of pads) {
      const fam = gpDetectFamily(pad.id);
      const prev = gp.prevButtons.get(pad.index) || [];
      const cur = [];
      let padHasInput = false;

      for (let i = 0; i < pad.buttons.length; i++) {
        const down = Boolean(pad.buttons[i] && (pad.buttons[i].pressed || pad.buttons[i].value > 0.5));
        cur[i] = down;
        if (down && !prev[i]) {
          padHasInput = true;
          anyJustPressed = true;
          if (!gp.active) {
            wakeConsumed = true;
          } else if (!wakeConsumed) {
            if (i === 12) gpHandleDirection(0, -1);
            else if (i === 13) gpHandleDirection(0, 1);
            else if (i === 14) gpHandleDirection(-1, 0);
            else if (i === 15) gpHandleDirection(1, 0);
            else gpHandleButton(i);
            gp.dirRepeatAt = (i >= 12 && i <= 15) ? now + 260 : gp.dirRepeatAt;
          }
        }
      }
      gp.prevButtons.set(pad.index, cur);

      const ax = pad.axes?.[0] || 0;
      const ay = pad.axes?.[1] || 0;
      const stickDirX = ax < -0.55 ? -1 : (ax > 0.55 ? 1 : 0);
      const stickDirY = ay < -0.55 ? -1 : (ay > 0.55 ? 1 : 0);
      const dpadDirX = cur[14] ? -1 : (cur[15] ? 1 : 0);
      const dpadDirY = cur[12] ? -1 : (cur[13] ? 1 : 0);
      const dirX = dpadDirX || stickDirX;
      const dirY = dpadDirY || stickDirY;

      if (stickDirX || stickDirY) padHasInput = true;
      if (padHasInput && !gp.active) {
        enterGamepadMode(fam);
        gp.dirRepeatAt = now + 300;
        wakeConsumed = true;
      } else if (gp.active && (dirX || dirY) && now >= gp.dirRepeatAt) {
        if (!anyJustPressed || stickDirX || stickDirY) {
          gpHandleDirection(dirX, dirY);
          gp.dirRepeatAt = now + 220;
        }
      } else if (!dirX && !dirY && gp.dirRepeatAt > 0 && now >= gp.dirRepeatAt - 260) {
        gp.dirRepeatAt = 0;
      }
      if (gp.active && padHasInput && fam !== gp.family) {
        gp.family = fam;
        refreshGamepadHints();
      }
    }

    if (gp.active && (anyJustPressed || now - gp.lastHintAt > 150)) {
      gp.lastHintAt = now;
      refreshGamepadHints();
    }

    gp.rafId = requestAnimationFrame(pollGamepads);
  }

  function startGamepadLoop() {
    if (gp.rafId !== null || !navigator.getGamepads) return;
    gp.rafId = requestAnimationFrame(pollGamepads);
  }

  document.addEventListener("mousedown", () => exitGamepadMode(), true);
  window.addEventListener("gamepadconnected", () => startGamepadLoop());
  window.addEventListener("gamepaddisconnected", () => {
    if (!navigator.getGamepads) return;
    const pads = Array.from(navigator.getGamepads()).filter(Boolean);
    if (!pads.length && gp.rafId !== null) {
      cancelAnimationFrame(gp.rafId);
      gp.rafId = null;
    }
  });
  window.addEventListener("focus", () => {
    if (navigator.getGamepads && Array.from(navigator.getGamepads()).some(Boolean)) {
      startGamepadLoop();
    }
  });
  if (navigator.getGamepads && Array.from(navigator.getGamepads()).some(Boolean)) {
    startGamepadLoop();
  }

  syncAudioUI();
  connectWS();
})();
