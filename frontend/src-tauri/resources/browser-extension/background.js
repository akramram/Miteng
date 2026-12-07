// Clicking the toolbar button (or Alt+Shift+M) on a tab starts sending that
// tab's audio to Miteng; clicking it again on the same tab stops.
// page-audio.js listens to the page's own media elements, bridge.js relays the
// samples here, and this worker streams them to Miteng over a local WebSocket.
// While Miteng is not running it retries every 2 seconds.
//
// Protocol: a JSON text "hello" {sampleRate, title, url}; Miteng answers
// {"type":"ready"} or closes. Then binary frames of little-endian Float32 mono
// samples. Miteng sends {"type":"stop"} when another tab takes over.

const MITENG_URL = 'ws://127.0.0.1:47920/tab';
const SAMPLE_RATE = 48000;
const MAX_BUFFERED_BYTES = 1 << 20;

const BADGE = {
  waiting: { text: '…', color: '#B7791F', title: "Waiting for Miteng to open. This tab's audio will be sent once Miteng is running." },
  connected: { text: 'REC', color: '#C53030', title: "This tab's audio is going to Miteng. Click to stop." },
  error: { text: '!', color: '#718096', title: '' },
};

// { tabId, title, url, port, socket, ready, retry } while a tab is captured.
let capture = null;

async function showState(tabId, state, message) {
  const badge = BADGE[state];
  try {
    if (!badge) {
      await chrome.action.setBadgeText({ tabId, text: '' });
      await chrome.action.setTitle({ tabId, title: "Send this tab's audio to Miteng" });
      return;
    }
    await chrome.action.setBadgeBackgroundColor({ tabId, color: badge.color });
    await chrome.action.setBadgeText({ tabId, text: badge.text });
    await chrome.action.setTitle({ tabId, title: message || badge.title });
  } catch {
    // The tab is gone.
  }
}

function stop(state, message) {
  const current = capture;
  if (!current) return;
  capture = null;
  clearTimeout(current.retry);
  if (current.socket) {
    current.socket.onclose = null;
    current.socket.close();
  }
  // The bridge sees the disconnect and tells the page to stop listening.
  current.port?.disconnect();
  chrome.storage.session.remove('tabId');
  showState(current.tabId, state, message);
}

function connect(current) {
  if (capture !== current) return;
  const socket = new WebSocket(MITENG_URL);
  socket.binaryType = 'arraybuffer';
  current.socket = socket;
  socket.onopen = () => {
    socket.send(JSON.stringify({ type: 'hello', sampleRate: SAMPLE_RATE, title: current.title, url: current.url }));
  };
  socket.onmessage = (event) => {
    if (typeof event.data !== 'string') return;
    const message = JSON.parse(event.data);
    if (message.type === 'ready') {
      current.ready = true;
      showState(current.tabId, 'connected');
    } else if (message.type === 'stop') {
      stop(null);
    }
  };
  socket.onclose = () => {
    if (capture !== current) return;
    current.socket = null;
    current.ready = false;
    showState(current.tabId, 'waiting');
    current.retry = setTimeout(() => connect(current), 2000);
  };
}

chrome.action.onClicked.addListener(async (tab) => {
  if (capture?.tabId === tab.id) {
    stop(null);
    return;
  }
  stop(null);
  const current = { tabId: tab.id, title: tab.title ?? '', url: tab.url ?? '', port: null, socket: null, ready: false, retry: null };
  capture = current;
  await chrome.storage.session.set({ tabId: tab.id });
  await showState(tab.id, 'waiting');
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['page-audio.js'], world: 'MAIN' });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['bridge.js'] });
  } catch (error) {
    if (capture === current) stop('error', `Miteng can't listen to this tab: ${error.message}`);
    return;
  }
  connect(current);
});

chrome.runtime.onConnect.addListener((port) => {
  const current = capture;
  if (port.name !== 'miteng-tab-audio' || !current || current.port || port.sender?.tab?.id !== current.tabId) {
    port.disconnect();
    return;
  }
  current.port = port;
  port.onMessage.addListener((encoded) => {
    const socket = current.socket;
    if (!current.ready || !socket || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount >= MAX_BUFFERED_BYTES) return;
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const pcm = new Int16Array(bytes.buffer);
    const samples = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i += 1) samples[i] = pcm[i] / 0x8000;
    socket.send(samples.buffer);
  });
  // The tab was closed or left the page.
  port.onDisconnect.addListener(() => {
    if (capture === current) stop(null);
  });
});

// A restarted worker has lost its capture; clear the badge it left behind.
chrome.storage.session.get('tabId').then(({ tabId }) => {
  if (tabId == null || capture) return;
  chrome.storage.session.remove('tabId');
  showState(tabId, null);
});
