// Runs in the captured page itself (main world). It listens to the page's own
// media elements, which is how Meet and Teams play each remote voice, rather
// than capturing the tab: tab capture mutes the tab, and replaying it from the
// extension bypasses the call's echo canceller, so the other side heard
// themselves whenever your mic was on. Playback here is left untouched.
// Muted elements (your own camera preview) are skipped. Samples go to
// bridge.js as Float32 mono blocks at 48 kHz.

(() => {
  if (window.__mitengPageAudio) return;

  const context = new AudioContext({ sampleRate: 48000 });
  const mix = context.createGain();
  const tap = context.createScriptProcessor(4096, 1, 1);
  mix.connect(tap);
  // Chrome only runs a ScriptProcessor that reaches the destination; it outputs silence.
  tap.connect(context.destination);
  tap.onaudioprocess = (event) => {
    const samples = new Float32Array(event.inputBuffer.getChannelData(0));
    window.postMessage({ miteng: 'pcm', samples }, location.origin, [samples.buffer]);
  };

  // Element -> the audio track it is tapped for.
  const tapped = new Map();

  function scan() {
    const seen = new Set();
    for (const element of document.querySelectorAll('audio, video')) {
      if (element.muted) continue;
      const known = tapped.get(element);
      let stream = element.srcObject instanceof MediaStream ? element.srcObject : known?.stream;
      if (!stream && element.currentSrc) {
        try {
          stream = element.captureStream();
        } catch {
          continue; // Cross-origin media can't be listened to.
        }
      }
      const track = stream?.getAudioTracks()[0];
      if (!track) continue;
      seen.add(element);
      if (known?.track === track) continue;
      known?.source.disconnect();
      const source = context.createMediaStreamSource(new MediaStream([track]));
      source.connect(mix);
      tapped.set(element, { stream, track, source });
    }
    for (const [element, entry] of tapped) {
      if (seen.has(element)) continue;
      entry.source.disconnect();
      tapped.delete(element);
    }
  }

  // Autoplay rules can start the context suspended until the page is used.
  const resume = () => context.state === 'suspended' && context.resume();
  window.addEventListener('pointerdown', resume, true);
  window.addEventListener('keydown', resume, true);
  resume();

  const timer = setInterval(scan, 1000);
  scan();

  function onMessage(event) {
    if (event.source !== window || event.data?.miteng !== 'stop') return;
    clearInterval(timer);
    window.removeEventListener('message', onMessage);
    window.removeEventListener('pointerdown', resume, true);
    window.removeEventListener('keydown', resume, true);
    context.close();
    delete window.__mitengPageAudio;
  }
  window.addEventListener('message', onMessage);
  window.__mitengPageAudio = true;
})();
