/** DC-029 test helpers: a 16 kHz mono PCM16 WAV (same layout as DC-020) and a browser-style multipart body. */
export function wav(seconds: number, fill = 7) {
  const dataBytes = Math.round(seconds * 16000) * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => [...value].forEach((c, i) => { bytes[at + i] = c.charCodeAt(0); });
  text(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, dataBytes, true);
  for (let i = 44; i < bytes.length; i += 2) bytes[i] = fill;
  return bytes;
}

/** Put ASCII marker text inside the audio samples, so a test can look for the raw audio in logs. */
export function wavWithMarker(seconds: number, marker: string) {
  const bytes = wav(seconds);
  for (let i = 0; i < marker.length; i++) bytes[100 + i] = marker.charCodeAt(i);
  return bytes;
}

export async function multipart(parts: Array<{ name: string; bytes: Uint8Array<ArrayBuffer>; type?: string }>) {
  const form = new FormData();
  for (const part of parts) form.append(part.name, new Blob([part.bytes], { type: part.type ?? 'audio/wav' }), 'speech.wav');
  const request = new Request('http://local/x', { method: 'POST', body: form });
  return { payload: Buffer.from(await request.arrayBuffer()), headers: { 'content-type': request.headers.get('content-type')! } };
}
