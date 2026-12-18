// One authenticated downstream utterance → one upstream transcription session.
// No chat tools, model/URL overrides, key forwarding or automatic audio replay.
import { WebSocket } from "ws";
import { PILOT_LIVE_MODEL } from "../platformDefaults.js";

export const PILOT_LIVE_FORMAT = "pcm16-24k-v1";
const endpoint = "wss://api.openai.com/v1/realtime?intent=transcription";
export type PilotSocketFactory = (url: string, opts: { headers: Record<string, string> }) => WebSocket;

export interface PilotLiveSession {
  append(pcm: Buffer): void;
  commit(): void;
  dispose(): void;
}

interface Options {
  key: string;
  factory?: PilotSocketFactory;
  timeoutMs: number;
  connectMs: number;
  textAllowed(chars: number): boolean;
  frameBudget: number;
  ready(): void;
  partial(text: string): void;
  final(text: string): void;
  unavailable(timeout: boolean): void;
  failed(timeout: boolean): void;
}

export function startPilotLive(options: Options): PilotLiveSession {
  const factory = options.factory ?? ((url, config) => new WebSocket(url, {
    ...config, handshakeTimeout: options.connectMs, followRedirects: false, perMessageDeflate: false,
    maxPayload: options.frameBudget,
  }));
  const socket = factory(endpoint, { headers: { Authorization: "Bearer " + options.key } });
  let phase: "connecting" | "configuring" | "streaming" | "committing" | "closed" = "connecting";
  let item: string | undefined;
  let preview = "";
  let timer = setTimeout(() => fail(true), options.connectMs);

  function dispose(): void {
    if (phase === "closed") return;
    phase = "closed";
    clearTimeout(timer);
    preview = "";
    if (socket.readyState < WebSocket.CLOSING) socket.close();
  }
  function fail(timeout = false): void {
    if (phase === "closed") return;
    const negotiating = phase === "connecting" || phase === "configuring";
    dispose();
    // Switching codecs is only possible before ready; afterwards never
    // re-upload a user's speech or use a partial transcript as a command.
    if (negotiating) options.unavailable(timeout);
    else options.failed(timeout);
  }
  function send(body: object): void {
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > options.frameBudget) return fail();
    try { socket.send(JSON.stringify(body)); } catch { fail(); }
  }

  socket.on("error", () => fail());
  socket.on("close", () => fail());
  socket.on("message", raw => {
    if (phase === "closed") return;
    let event: Record<string, unknown>;
    try { event = JSON.parse(String(raw)); } catch { return fail(); }
    if (!event || typeof event.type !== "string") return fail();
    if (event.type === "error" || event.type === "conversation.item.input_audio_transcription.failed") return fail();
    if (event.type === "session.created" && phase === "connecting") {
      phase = "configuring";
      send({
        type: "session.update",
        session: { type: "transcription", audio: { input: {
          format: { type: "audio/pcm", rate: 24000 },
          transcription: { model: PILOT_LIVE_MODEL, delay: "low" },
          turn_detection: null,
        } } },
      });
      return;
    }
    if (event.type === "session.updated" && phase === "configuring") {
      clearTimeout(timer);
      phase = "streaming";
      options.ready();
      return;
    }
    if (phase !== "streaming" && phase !== "committing") return;
    if (event.type !== "conversation.item.input_audio_transcription.delta" &&
        event.type !== "conversation.item.input_audio_transcription.completed" &&
        event.type !== "input_audio_buffer.committed") return;
    if (typeof event.item_id !== "string" || !event.item_id || (item && item !== event.item_id)) return fail();
    item = event.item_id;
    if (event.type === "conversation.item.input_audio_transcription.delta") {
      if (typeof event.delta !== "string" || !event.delta) return;
      preview += event.delta;
      if (!options.textAllowed(preview.length)) return fail();
      options.partial(preview);
    } else if (event.type === "conversation.item.input_audio_transcription.completed") {
      if (phase !== "committing" || typeof event.transcript !== "string" || !options.textAllowed(event.transcript.length)) return fail();
      dispose();
      options.final(event.transcript.trim());
    }
  });
  return {
    append(pcm) {
      if (phase !== "streaming") return fail();
      send({ type: "input_audio_buffer.append", audio: pcm.toString("base64") });
    },
    commit() {
      if (phase !== "streaming") return;
      phase = "committing";
      timer = setTimeout(() => fail(true), options.timeoutMs);
      send({ type: "input_audio_buffer.commit" });
    },
    dispose,
  };
}
