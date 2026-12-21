import { renderGuest } from "./guest";
import type { Job } from "./labProtocol";

// Do not reflect input, stack traces, or exception messages into the transcript.
self.onmessage = async ({ data }: MessageEvent<Job>) => {
  try { self.postMessage({ ok: true, frame: await renderGuest(data) }); }
  catch { self.postMessage({ ok: false }); }
};
