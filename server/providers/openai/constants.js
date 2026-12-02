import { VOICE_MODELS } from '../../../src/voice/voiceCost.js';

// Sourced from the shared voice-model registry so the client's cost estimate
// can never be computed against a different model than the session runs on.
const OPENAI_REALTIME_MODEL_DEFAULT = VOICE_MODELS.standard.id;

const OPENAI_REALTIME_MODEL_MINI_DEFAULT = VOICE_MODELS.mini.id;

const OPENAI_REALTIME_VOICE_DEFAULT = 'marin';

// Medium thinks a little more before answering, so voice can connect what is
// on the map and discuss it; low is faster and cheaper.
const OPENAI_REALTIME_REASONING_DEFAULT = 'medium';

// The conversation voice remembers, in tokens (the most realtime.js allows):
// enough for a longer back-and-forth. 3000 keeps only the last few turns.
const OPENAI_REALTIME_CONTEXT_TOKENS_DEFAULT = 12000;

const OPENAI_REALTIME_CONTEXT_RETENTION_DEFAULT = 0.5;

const OPENAI_HUD_SUMMARY_MODEL_DEFAULT = 'gpt-5-nano';

/** Input transcription for voice captions; OPENAI_REALTIME_TRANSCRIBE_MODEL=off disables it. */
const OPENAI_REALTIME_TRANSCRIBE_MODEL_DEFAULT = 'gpt-4o-mini-transcribe';

export {
  OPENAI_HUD_SUMMARY_MODEL_DEFAULT,
  OPENAI_REALTIME_MODEL_MINI_DEFAULT,
  OPENAI_REALTIME_MODEL_DEFAULT,
  OPENAI_REALTIME_VOICE_DEFAULT,
  OPENAI_REALTIME_REASONING_DEFAULT,
  OPENAI_REALTIME_CONTEXT_TOKENS_DEFAULT,
  OPENAI_REALTIME_CONTEXT_RETENTION_DEFAULT,
  OPENAI_REALTIME_TRANSCRIBE_MODEL_DEFAULT,
};
