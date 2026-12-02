// Runs in every frame of the live player, in the page's own world, before the page's scripts (see player-preload.ts).
// In the top frame it reports the slide position and has the helpers the app drives the player with; in video
// frames (YouTube and Drive players) it handles play and pause, pins playback to the best quality, and reports the
// video's state. Audio from every frame is routed to the app, which plays it on the chosen devices.
// It runs as a function the preload hands to the page, so it can't use anything from around it.
export function tracker() {
  // The app's end of things, in the top frame only (the frames below post to the top frame).
  const host = m => { try { window.__ppHost.post(m); } catch (e) {} };

  const diag = text => { try { window.top.postMessage({ gsAudioDiag: location.host + ': ' + text }, '*'); } catch (e) {} };

  // Slides serves audio from another Google domain. Ask for it with CORS so the app can capture
  // it: without CORS the browser silences cross-site audio once it's routed through Web Audio.
  // Without credentials, since Google only allows CORS for those; the app adds the account's
  // cookies to the request itself, so files only shared with it load too. If CORS is still
  // refused, it plays directly.
  const googleHost = url => {
    try { const h = new URL(url, location.href).host; return h !== location.host && /(^|\.)google(usercontent)?\.com$/.test(h); }
    catch (e) { return false; }
  };
  const corsFor = (el, url) => {
    if (el instanceof HTMLAudioElement && el.crossOrigin === null && el.dataset.gsDirect !== '1' && googleHost(url)) el.crossOrigin = 'anonymous';
  };
  const srcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
  Object.defineProperty(HTMLMediaElement.prototype, 'src', {
    configurable: true, enumerable: srcDesc.enumerable, get: srcDesc.get,
    set(v) { corsFor(this, v); srcDesc.set.call(this, v); },
  });
  const setAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if (this instanceof HTMLMediaElement && String(name).toLowerCase() === 'src') corsFor(this, value);
    return setAttr.call(this, name, value);
  };

  // Audio tap (every frame): route each <video>/<audio> into Web Audio instead of the speakers
  // and forward the samples to the app, which plays them on the chosen devices.
  (() => {
    let ctx = null, mix = null, sent = 0;
    const tapped = new WeakSet();
    const toBase64 = f32 => {
      const u8 = new Uint8Array(f32.buffer);
      let s = '';
      for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      return btoa(s);
    };
    // Sends a block of interleaved stereo samples to the app, unless it's silence.
    const send = out => {
      let peak = 0;
      for (let i = 0; i < out.length; i++) { const a = Math.abs(out[i]); if (a > peak) peak = a; }
      if (peak < 1e-5) return;
      window.top.postMessage({ gsAudio: toBase64(out), rate: ctx.sampleRate }, '*');
      sent++;
    };
    // Collects 512-frame blocks (about 11 ms, the delay this adds) on the audio thread. A
    // ScriptProcessor (the fallback) runs on the page's main thread, and whenever that's a
    // little late Chromium drops 128-frame slices of audio, heard as clicks.
    const worklet = `registerProcessor('gs-tap', class extends AudioWorkletProcessor {
      constructor() { super(); this.buf = new Float32Array(1024); this.n = 0; }
      process(inputs) {
        const inp = inputs[0];
        if (inp && inp.length) {
          const L = inp[0], R = inp[1] || inp[0];
          for (let i = 0; i < L.length; i++) {
            this.buf[2 * this.n] = L[i]; this.buf[2 * this.n + 1] = R[i];
            if (++this.n === 512) { this.port.postMessage(this.buf, [this.buf.buffer]); this.buf = new Float32Array(1024); this.n = 0; }
          }
        }
        return true;
      }
    });`;
    const setup = () => {
      // At the output device's own rate (the app resamples), so Chromium doesn't have to.
      ctx = new AudioContext();
      mix = ctx.createGain();
      const silent = ctx.createGain();
      silent.gain.value = 0; // keeps the capture node running without playing anything locally
      silent.connect(ctx.destination);
      const scriptProcessor = () => {
        const proc = ctx.createScriptProcessor(2048, 2, 2);
        proc.onaudioprocess = e => {
          const L = e.inputBuffer.getChannelData(0), R = e.inputBuffer.getChannelData(1);
          const out = new Float32Array(L.length * 2);
          for (let i = 0; i < L.length; i++) { out[2 * i] = L[i]; out[2 * i + 1] = R[i]; }
          send(out);
        };
        mix.connect(proc); proc.connect(silent);
      };
      const blobUrl = URL.createObjectURL(new Blob([worklet], { type: 'application/javascript' }));
      const dataUrl = 'data:application/javascript;base64,' + btoa(worklet);
      ctx.audioWorklet.addModule(blobUrl).catch(() => ctx.audioWorklet.addModule(dataUrl)).then(() => {
        const node = new AudioWorkletNode(ctx, 'gs-tap', { channelCount: 2, channelCountMode: 'explicit', outputChannelCount: [2] });
        node.port.onmessage = e => send(e.data);
        mix.connect(node); node.connect(silent);
        diag('capturing on the audio thread @' + ctx.sampleRate);
      }).catch(err => {
        diag('audio worklet unavailable (' + err + '), using ScriptProcessor @' + ctx.sampleRate);
        scriptProcessor();
      });
    };
    // Reload a media element with or without CORS, keeping its position and play state.
    const reload = (m, cors) => {
      const t = m.currentTime, playing = !m.paused;
      if (cors) m.crossOrigin = 'anonymous'; else m.removeAttribute('crossorigin');
      m.load();
      try { m.currentTime = t; } catch (e) {}
      if (playing) m.play().catch(() => {});
    };
    // If CORS is refused, play it normally rather than not at all. Played normally, it goes to
    // the Windows default device, not the ones the app plays on.
    document.addEventListener('error', e => {
      const m = e.target;
      if (m instanceof HTMLAudioElement && m.crossOrigin && !tapped.has(m) && m.dataset.gsDirect !== '1') {
        m.dataset.gsDirect = '1';
        diag('CORS refused, playing directly: ' + (m.currentSrc || m.src).slice(0, 60));
        reload(m, false);
      }
    }, true);
    setInterval(() => {
      for (const m of document.querySelectorAll('video, audio')) {
        if (tapped.has(m)) continue;
        if (m instanceof HTMLAudioElement) {
          if (m.dataset.gsDirect === '1') continue;
          const src = m.currentSrc || m.src;
          if (m.crossOrigin === null && src && googleHost(src)) { reload(m, true); continue; } // set before we could catch it
          // Only tap audio that has loaded with CORS; tapping anything else would make it go silent.
          if (src && googleHost(src) && (m.crossOrigin !== 'anonymous' || m.readyState < 1 || m.error)) continue;
          if (!src) continue;
        }
        tapped.add(m);
        try {
          if (!ctx) setup();
          ctx.createMediaElementSource(m).connect(mix);
          diag('tapped ' + m.tagName + ' ' + (m.currentSrc || m.src || '').slice(0, 60));
        } catch (err) { diag('tap failed ' + m.tagName + ': ' + err); }
      }
      if (ctx && ctx.state === 'suspended') ctx.resume();
    }, 250);
    setInterval(() => {
      const media = [...document.querySelectorAll('video, audio')];
      if (ctx || media.length) diag('ctx=' + (ctx && ctx.state) + ' sent=' + sent + ' media=' + media.map(m => m.tagName + (m.paused ? ':paused' : ':playing') + (m.muted ? ':muted' : '') + (tapped.has(m) ? ':tapped' : '') + (m.dataset.gsDirect === '1' ? ':direct' : '')).join(','));
      sent = 0;
    }, 2000);
  })();

  if (window.top !== window) {
    const player = () => document.getElementById('movie_player');
    const media = () => document.querySelector('video');
    const names = { '-1': 'ready', 0: 'ended', 1: 'playing', 2: 'paused', 3: 'buffering', 5: 'ready' };
    const best = p => ((p.getAvailableQualityLevels && p.getAvailableQualityLevels()) || []).find(q => q !== 'auto') || '';
    let pinned = '';
    // The output is a program feed: hide YouTube's play button, title bar, controls and overlays.
    const hideChrome = () => {
      if (document.getElementById('gs-hide-chrome') || !document.head) return;
      const st = document.createElement('style');
      st.id = 'gs-hide-chrome';
      st.textContent = '.ytp-large-play-button,.ytp-chrome-top,.ytp-chrome-bottom,.ytp-gradient-top,.ytp-gradient-bottom,' +
        '.ytp-pause-overlay,.ytp-watermark,.ytp-show-cards-title,.ytp-ce-element,.ytp-spinner,.ytp-contextmenu,' +
        '.ytp-tooltip,.ytp-bezel,.ytp-paid-content-overlay,.ytp-impression-link{display:none!important}' +
        '*{cursor:none!important}';
      document.head.appendChild(st);
    };
    document.addEventListener('DOMContentLoaded', hideChrome);
    const enforceQuality = () => {
      const p = player();
      if (!p || !p.getPlaybackQuality) return;
      const b = best(p);
      if (!b || (pinned === b && p.getPlaybackQuality() === b)) return;
      try { p.setPlaybackQualityRange(b, b); } catch (e) {}
      try { p.setPlaybackQuality(b); } catch (e) {}
      pinned = b;
    };
    const report = () => {
      const p = player(), v = media();
      if (!p && !v) return;
      const yt = p && p.getPlayerState;
      const state = yt ? (names[p.getPlayerState()] || 'ready') : (v.ended ? 'ended' : v.paused ? 'paused' : 'playing');
      const position = yt && p.getCurrentTime ? p.getCurrentTime() : (v ? v.currentTime : 0);
      const duration = yt && p.getDuration ? p.getDuration() : (v && isFinite(v.duration) ? v.duration : 0);
      window.top.postMessage({ gsVideoState: {
        kind: 'video',
        state,
        quality: p && p.getPlaybackQuality ? p.getPlaybackQuality() : '',
        best: p && p.getAvailableQualityLevels ? best(p) : '',
        resolution: v && v.videoWidth ? v.videoWidth + 'x' + v.videoHeight : '',
        available: p && p.getAvailableQualityLevels ? p.getAvailableQualityLevels().join(',') : '',
        size: Math.round(innerWidth) + 'x' + Math.round(innerHeight),
        position: Math.floor(position || 0),
        duration: Math.floor(duration || 0),
      } }, '*');
    };
    window.addEventListener('message', e => {
      const cmd = e.data && e.data.gsVideo;
      if (!cmd) return;
      for (const f of document.querySelectorAll('iframe')) { try { f.contentWindow.postMessage(e.data, '*'); } catch (err) {} }
      const p = player(), v = media();
      if (cmd === 'restart') {
        // Back to the start; keeps playing if it was playing.
        if (p && p.seekTo) p.seekTo(0, true); else if (v) v.currentTime = 0;
        setTimeout(report, 300);
        return;
      }
      const playing = p && p.getPlayerState ? [1, 3].includes(p.getPlayerState()) : !!(v && !v.paused);
      const play = cmd === 'play' || (cmd === 'toggle' && !playing);
      if (p && p.playVideo) { enforceQuality(); play ? p.playVideo() : p.pauseVideo(); }
      else if (v) { play ? v.play() : v.pause(); }
      setTimeout(report, 300);
    });
    setInterval(() => { hideChrome(); enforceQuality(); report(); }, 500);
    return;
  }

  const key = (k, kc) => {
    for (const type of ['keydown', 'keypress', 'keyup']) {
      document.body.dispatchEvent(new KeyboardEvent(type, {
        key: k, code: k.length === 1 ? 'Digit' + k : k, keyCode: kc, which: kc,
        charCode: type === 'keypress' ? kc : 0, bubbles: true, cancelable: true }));
    }
  };

  // Video players on other slides stay in the page, hidden. Only the visible one counts:
  // audio and state from hidden ones are ignored, and they're paused when the slide changes
  // (otherwise a video left playing keeps sending choppy audio, heard as a buzz).
  const visibleFrames = () => [...document.querySelectorAll('iframe')].filter(f =>
    f.checkVisibility ? f.checkVisibility({ visibilityProperty: true, opacityProperty: true }) : f.getClientRects().length > 0);
  const fromVisible = src => src === window || visibleFrames().some(f => f.contentWindow === src);

  let media = {}; // pageId -> [{ kind, fileId }], from the app (parsed from the deck)
  let frameVideo = null, frameVideoAt = 0;
  window.addEventListener('message', e => {
    const d = e.data;
    if (!d) return;
    if (d.gsVideoState) { if (fromVisible(e.source)) { frameVideo = d.gsVideoState; frameVideoAt = Date.now(); } }
    else if (d.gsAudio) { if (fromVisible(e.source)) host('{"audio":"' + (d.rate | 0) + ':' + d.gsAudio + '"}'); }
    else if (d.gsAudioDiag) host(JSON.stringify({ diag: d.gsAudioDiag }));
  });

  const pageId = () => (new URLSearchParams(location.search).get('slide') || '').replace(/^id\./, '');
  // The <audio> element for the current slide's audio (Slides keeps one per clip, shared by slides using the same file).
  const slideAudio = () => {
    const ids = (media[pageId()] || []).filter(m => m.kind === 'audio' && m.fileId).map(m => m.fileId);
    if (!ids.length) return null;
    const els = [...document.querySelectorAll('audio')].filter(a => ids.some(id => (a.currentSrc || a.src || '').includes(id)));
    return els.find(a => !a.paused) || els[els.length - 1] || null;
  };
  const audioState = a => ({
    kind: 'audio',
    state: a.ended ? 'ended' : !a.paused ? 'playing' : a.currentTime > 0 ? 'paused' : 'ready',
    quality: '', best: '', resolution: '', available: '', size: '',
    position: Math.floor(a.currentTime || 0),
    duration: isFinite(a.duration) ? Math.floor(a.duration) : 0,
  });
  const videoVisible = () => visibleFrames().length > 0 && Date.now() - frameVideoAt < 1500;

  // ---- Part of a deck (in a master deck): what Next and Previous do at its ends ----
  let range = null;   // { first, last, trimmedStart, trimmedEnd, firstSteps, lastSteps }
  let presses = 0;    // clicks used on the current slide
  let pressPage = '';
  const edge = dir => host(JSON.stringify({ edge: dir }));
  const press = dir => dir > 0 ? key('ArrowRight', 39) : key('ArrowLeft', 37);
  // Whether the slide's drawing changes just after a click, i.e. the click had something to do.
  const movesSoon = () => new Promise(done => {
    let moved = false;
    const seen = new MutationObserver(() => { moved = true; });
    for (const svg of document.querySelectorAll('svg')) seen.observe(svg, { attributes: true, childList: true, subtree: true });
    setTimeout(() => { seen.disconnect(); done(moved); }, 70);
  });
  const step = async dir => {
    const page = pageId();
    if (page !== pressPage) { pressPage = page; presses = 0; }
    const atEnd = range && page === (dir > 0 ? range.last : range.first);
    if (!atEnd) { press(dir); presses += dir; return; }
    if (dir > 0 ? range.trimmedEnd : range.trimmedStart) {
      // There are more slides, left out of this show. The player moves straight away, so if this
      // click left the slide, step back before anything is drawn.
      press(dir);
      if (pageId() !== page) { press(-dir); edge(dir); }
      return;
    }
    // The deck's own first or last slide: the player stays put once its animations are done.
    const steps = dir > 0 ? range.lastSteps : range.firstSteps;
    if (steps === 0) { edge(dir); return; }
    if (dir > 0) {
      const used = presses++;
      const moved = movesSoon();
      press(1);
      // Beyond its clicks, a click may still finish an animation that's running.
      if (used >= steps && (used > steps + 1 || !(await moved)) && pageId() === page) { presses = steps; edge(1); }
    } else if (presses > 0) { presses--; press(-1); } else edge(-1);
  };

  window.__gs = {
    key,
    step,
    setRange: r => { range = r; },
    goto: n => { for (const ch of String(n)) key(ch, ch.charCodeAt(0)); key('Enter', 13); },
    setMedia: m => { media = m || {}; },
    video: cmd => {
      if (videoVisible()) {
        for (const f of visibleFrames()) { try { f.contentWindow.postMessage({ gsVideo: cmd }, '*'); } catch (e) {} }
        return;
      }
      const a = slideAudio();
      if (!a) return;
      if (cmd === 'restart') { a.currentTime = 0; return; }
      const play = cmd === 'play' || (cmd === 'toggle' && a.paused);
      if (play) a.play().catch(() => {}); else a.pause();
    },
  };
  document.addEventListener('DOMContentLoaded', () => {
    const s = document.createElement('style');
    s.textContent = '*{cursor:none!important}';
    document.head.appendChild(s);
  });

  let last = '', lastVideo = '', lastPage = '', shown = [];
  setInterval(() => {
    const page = pageId();
    if (page !== lastPage) {
      lastPage = page;
      // Pause the videos of the slide we just left, once they're hidden. Only those: a video
      // on the new slide may still be loading in and about to start by itself.
      const leaving = shown;
      setTimeout(() => {
        const visible = new Set(visibleFrames());
        for (const f of leaving)
          if (!visible.has(f)) { try { f.contentWindow.postMessage({ gsVideo: 'pause' }, '*'); } catch (e) {} }
      }, 400);
    }
    shown = visibleFrames();

    let v = videoVisible() ? frameVideo : null;
    if (!v) { const a = slideAudio(); if (a) v = audioState(a); }
    const vmsg = JSON.stringify({ video: v });
    if (vmsg !== lastVideo) { lastVideo = vmsg; host(vmsg); }

    const cap = document.querySelector('.punch-viewer-navbar-page [aria-setsize]');
    if (!cap) return;
    const slide = parseInt((cap.innerText || cap.textContent || '').replace(/\D+/g, ''), 10);
    const count = parseInt(cap.getAttribute('aria-setsize'), 10);
    if (!slide || !count) return;
    const nb = document.querySelector('.punch-viewer-navbar');
    const contentH = Math.round(nb ? nb.getBoundingClientRect().top : innerHeight);
    const slideParam = new URLSearchParams(location.search).get('slide') || '';
    const deck = (location.pathname.match(/\/d\/([^/]+)/) || [])[1] || '';
    const msg = JSON.stringify({ slide, count, contentH, slideParam, deck });
    if (msg !== last) { last = msg; host(msg); }
  }, 100);
}
