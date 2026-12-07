// Runs in the captured tab's isolated world: relays page-audio.js samples to
// the service worker, which holds the connection to Miteng. Extension messages
// are JSON, so each block travels as base64 of little-endian Int16 samples.
// When the worker ends the capture (or goes away), the page stops listening.

(() => {
  if (window.__mitengBridge) return;
  window.__mitengBridge = true;

  const port = chrome.runtime.connect({ name: 'miteng-tab-audio' });

  function relay(event) {
    if (event.source !== window || event.data?.miteng !== 'pcm') return;
    const samples = event.data.samples;
    const pcm = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) pcm[i] = Math.max(-1, Math.min(1, samples[i])) * 0x7fff;
    const bytes = new Uint8Array(pcm.buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    port.postMessage(btoa(binary));
  }

  window.addEventListener('message', relay);
  port.onDisconnect.addListener(() => {
    window.removeEventListener('message', relay);
    window.postMessage({ miteng: 'stop' }, location.origin);
    window.__mitengBridge = false;
  });
})();
