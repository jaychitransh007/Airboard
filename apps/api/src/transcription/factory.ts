import { DeepgramFluxProvider } from "./deepgramFlux";
import type {
  RealtimeTranscriptionProvider,
  TranscriptionLogger,
  TranscriptionRuntimeConfig,
} from "./types";

export function createTranscriptionProvider(
  config: TranscriptionRuntimeConfig,
  dependencies: { log?: TranscriptionLogger } = {},
): RealtimeTranscriptionProvider | null {
  if (config.provider === "deepgram" && config.apiKey) {
    return new DeepgramFluxProvider(config, dependencies);
  }
  return null;
}
