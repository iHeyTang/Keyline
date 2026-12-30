export {
  formatVoiceDuration,
  insertTranscriptAtSelection,
  isCloudVoiceSupported,
  mergeTranscriptIntoDraft,
  normalizeVoiceErrorMessage,
  pickSupportedAudioMimeType,
  type InsertTranscriptResult,
  type TextSelectionRange,
} from "../../shared/voice-audio.ts";

export {
  useCloudVoiceRecorder as useMobileCloudVoice,
  type CloudVoicePhase as MobileVoicePhase,
  type UseCloudVoiceRecorderOptions as UseMobileCloudVoiceOptions,
} from "../../shared/useCloudVoiceRecorder.ts";
