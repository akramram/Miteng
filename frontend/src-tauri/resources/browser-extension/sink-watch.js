// Runs in the captured tab. Chrome mutes a captured tab, so the extension plays
// its audio again; this reports which speaker the page chose (for example
// Meet's "Speakers" setting) so the replay goes there instead of the system
// default. Device ids differ per origin, so the label is sent.

(() => {
  if (window.__mitengSinkWatch) {
    window.__mitengSinkWatch.resend();
    return;
  }
  let last;
  let timer = null;

  async function chosenSpeakerLabel() {
    const sinkIds = [...document.querySelectorAll('audio, video')]
      .filter((element) => (element.srcObject || element.currentSrc) && element.sinkId && element.sinkId !== 'default')
      .map((element) => element.sinkId);
    if (sinkIds.length === 0) return null;
    const devices = await navigator.mediaDevices.enumerateDevices();
    const device = devices.find((d) => d.kind === 'audiooutput' && d.deviceId === sinkIds[0]);
    return device?.label || null;
  }

  async function check() {
    let label;
    try {
      label = await chosenSpeakerLabel();
    } catch {
      return;
    }
    if (label === last) return;
    last = label;
    try {
      await chrome.runtime.sendMessage({ target: 'background', type: 'sink', label });
    } catch {
      // The extension was reloaded or removed.
      clearInterval(timer);
    }
  }

  window.__mitengSinkWatch = {
    resend() {
      last = undefined;
      check();
    },
    stop() {
      clearInterval(timer);
      delete window.__mitengSinkWatch;
    },
  };
  check();
  timer = setInterval(check, 1000);
})();
