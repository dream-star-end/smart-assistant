import { useEffect, useRef } from "react";
import { useVoiceInput, type VoiceState } from "../hooks/useVoiceInput";
import { VOICE_CANCEL_EVENT } from "./composer/voiceEvents";

export { VOICE_CANCEL_EVENT };

export default function ComposerVoiceController({
  toggleNonce,
  getToken,
  onText,
  onError,
  onStateChange,
}: {
  toggleNonce: number;
  getToken?: () => string | null;
  onText: (text: string) => void;
  onError: (msg: string) => void;
  onStateChange: (state: VoiceState) => void;
}) {
  const voice = useVoiceInput({ getToken, onText, onError });
  const toggleRef = useRef(voice.toggle);
  toggleRef.current = voice.toggle;
  const stopRef = useRef(voice.stop);
  stopRef.current = voice.stop;
  const cancelRef = useRef(voice.cancel);
  cancelRef.current = voice.cancel;
  const stateRef = useRef<VoiceState>(voice.state);
  stateRef.current = voice.state;
  const handledNonceRef = useRef(0);

  useEffect(() => {
    onStateChange(voice.state);
  }, [voice.state, onStateChange]);

  useEffect(() => {
    if (toggleNonce === 0 || toggleNonce === handledNonceRef.current) return;
    handledNonceRef.current = toggleNonce;
    toggleRef.current();
  }, [toggleNonce]);

  useEffect(() => {
    const onCancel = () => {
      if (stateRef.current === "recording" || stateRef.current === "connecting") {
        cancelRef.current();
      }
    };
    window.addEventListener(VOICE_CANCEL_EVENT, onCancel);
    return () => window.removeEventListener(VOICE_CANCEL_EVENT, onCancel);
  }, []);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState !== "hidden") return;
      if (stateRef.current === "recording") {
        stopRef.current();
      } else if (stateRef.current === "connecting") {
        cancelRef.current();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  return null;
}
