const result = document.getElementById('result');

document.getElementById('allow').addEventListener('click', async () => {
  try {
    const media = await navigator.mediaDevices.getUserMedia({ audio: true });
    media.getTracks().forEach((track) => track.stop());
  } catch (error) {
    result.textContent = `Not allowed: ${error.message}. The tab keeps playing on the system default speaker.`;
    return;
  }
  result.textContent = 'Done. You can close this tab.';
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'device-names-allowed' });
});
