import { IMAGE_CREDIT_ESTIMATES } from './creditEstimates.js';

// This package ships independently. Its public capability mirror is exercised
// against discovery and the estimate service for every model by the contract tests.
const IMAGE_MODELS = Object.keys(IMAGE_CREDIT_ESTIMATES);
export const ESTIMATE_SOUND_ON_MODELS: readonly string[] = [
  'seedance-2',
  'seedance-2-fast',
  'seedance-2.5',
  'seedance-2.6',
  'seedance-2.6-flash',
  'muse-2',
  'grok-imagine-1.5',
  'wan-3.0',
];
const REFERENCE_IMAGE_URL_LIMITS: Readonly<Record<string, number>> = {
  'seedance-2.5': 30,
  'seedance-2': 10,
  'seedance-2-fast': 10,
  'gemini-omni-video': 7,
  'veo3-lite': 3,
  'muse-2': 20,
  'seedance-2.6-flash': 10,
  'seedance-2.6': 30,
  'grok-imagine-1.5': 7,
  'minimax-h3': 3,
  'wan-3.0': 5,
  'kling-4-flash': 5,
};
type VideoResolution = '480p' | '720p' | '768p' | '1080p';
type VideoAudioMode = 'always' | 'optional' | 'reference_only' | 'off';

interface VideoCapabilities {
  resolutions: readonly VideoResolution[];
  audioMode: VideoAudioMode;
  supportsKeyframes: boolean;
}

const VIDEO_CAPABILITIES: Readonly<Record<string, VideoCapabilities>> = {
  kling: { resolutions: ['720p'], audioMode: 'optional', supportsKeyframes: false },
  'kling-3': { resolutions: ['720p'], audioMode: 'optional', supportsKeyframes: true },
  'kling-3-pro': { resolutions: ['1080p'], audioMode: 'optional', supportsKeyframes: true },
  'veo3-lite': { resolutions: ['1080p'], audioMode: 'always', supportsKeyframes: true },
  'grok-imagine': { resolutions: ['720p'], audioMode: 'off', supportsKeyframes: false },
  'wan-2.6': { resolutions: ['1080p'], audioMode: 'off', supportsKeyframes: false },
  'hailuo-02-standard': { resolutions: ['768p'], audioMode: 'off', supportsKeyframes: true },
  'seedance-1.5-pro': { resolutions: ['720p'], audioMode: 'off', supportsKeyframes: false },
  'seedance-2': {
    resolutions: ['480p', '720p', '1080p'],
    audioMode: 'optional',
    supportsKeyframes: false,
  },
  'seedance-2-fast': {
    resolutions: ['480p', '720p', '1080p'],
    audioMode: 'optional',
    supportsKeyframes: false,
  },
  'seedance-2.5': {
    resolutions: ['480p', '720p', '1080p'],
    audioMode: 'optional',
    supportsKeyframes: false,
  },
  'gemini-omni-video': {
    resolutions: ['720p', '1080p'],
    audioMode: 'always',
    supportsKeyframes: false,
  },
  'muse-2': { resolutions: ['720p'], audioMode: 'always', supportsKeyframes: false },
  'seedance-2.6-flash': {
    resolutions: ['720p', '1080p'],
    audioMode: 'optional',
    supportsKeyframes: true,
  },
  'seedance-2.6': {
    resolutions: ['720p', '1080p'],
    audioMode: 'optional',
    supportsKeyframes: true,
  },
  'grok-imagine-1.5': {
    resolutions: ['480p', '720p', '1080p'],
    audioMode: 'optional',
    supportsKeyframes: true,
  },
  'minimax-h3': {
    resolutions: ['720p', '1080p'],
    audioMode: 'always',
    supportsKeyframes: true,
  },
  'wan-3.0': {
    resolutions: ['480p', '720p', '1080p'],
    audioMode: 'optional',
    supportsKeyframes: true,
  },
  'kling-4-flash': {
    resolutions: ['720p'],
    audioMode: 'reference_only',
    supportsKeyframes: false,
  },
};

interface MediaRequest {
  resolution?: unknown;
  aspect_ratio?: unknown;
  sound?: unknown;
  hasStartFrame?: boolean;
  hasEndFrame?: boolean;
  referenceCount?: number;
}

interface EffectiveSettings {
  resolution?: string;
  aspect_ratio?: string;
  sound?: boolean;
}

const PORTRAIT_ART_MODELS = new Set([
  'flux-pro',
  'flux-max',
  'imagen4',
  'imagen4-fast',
  'seedream',
  'seedream-5.5',
]);

export function resolveMediaSettings(
  kind: 'video' | 'image' | 'carousel',
  model: string,
  request: MediaRequest
): EffectiveSettings | { error: string } {
  const {
    resolution,
    aspect_ratio: ratio,
    sound,
    hasStartFrame,
    hasEndFrame,
    referenceCount = 0,
  } = request;
  if (kind !== 'video') {
    if (!IMAGE_MODELS.includes(model)) return { error: 'Unknown image model.' };
    if (resolution != null || sound != null)
      return { error: 'resolution and sound are only supported for video.' };
    const carousel = kind === 'carousel';
    const ratios = carousel ? ['1:1', '9:16', '4:5'] : ['16:9', '9:16', '1:1', '3:4', '4:3'];
    const portrait = carousel && PORTRAIT_ART_MODELS.has(model);
    if (
      ratio != null &&
      (typeof ratio !== 'string' || !ratios.includes(ratio) || (ratio === '4:5' && portrait))
    ) {
      return { error: `${model} does not support the requested ${kind} aspect_ratio.` };
    }
    return { aspect_ratio: ratio ?? (carousel ? (portrait ? '3:4' : '4:5') : '1:1') };
  }
  if (!Object.hasOwn(VIDEO_CAPABILITIES, model)) return { error: 'Unknown video model.' };
  const caps = VIDEO_CAPABILITIES[model];
  if (
    resolution != null &&
    (typeof resolution !== 'string' ||
      resolution === '768p' ||
      !(caps.resolutions as readonly string[]).includes(resolution))
  ) {
    return {
      error: `${model} does not support this resolution. ${caps.resolutions[0] === '768p' ? 'Omit resolution for native output.' : 'Choose ' + caps.resolutions.join(' or ') + '.'}`,
    };
  }
  const ignoresRatio =
    model === 'wan-2.6' ||
    model === 'hailuo-02-standard' ||
    (hasStartFrame && (model === 'grok-imagine' || model === 'minimax-h3'));
  const ratios =
    model === 'veo3-lite' || model === 'gemini-omni-video'
      ? ['16:9', '9:16']
      : ['16:9', '9:16', '1:1'];
  if (ratio != null && (ignoresRatio || typeof ratio !== 'string' || !ratios.includes(ratio))) {
    return { error: `${model} cannot honour the requested aspect_ratio in this mode.` };
  }
  if (hasStartFrame && model === 'kling') return { error: 'kling does not support image_url.' };
  if (hasEndFrame && !hasStartFrame) return { error: 'end_frame_url requires image_url.' };
  if (hasEndFrame && !caps.supportsKeyframes)
    return { error: `${model} does not support end_frame_url.` };
  const limit = REFERENCE_IMAGE_URL_LIMITS[model] ?? 0;
  if (referenceCount > limit)
    return { error: `${model} accepts at most ${limit} reference_image_urls.` };
  if (sound === true && caps.audioMode === 'off')
    return { error: `${model} does not support native audio.` };
  if (sound === false && caps.audioMode === 'always')
    return { error: `${model} always generates audio.` };
  if (sound === true && caps.audioMode === 'reference_only' && !referenceCount)
    return { error: `${model} audio requires reference_image_urls.` };
  return {
    resolution:
      typeof resolution === 'string'
        ? resolution
        : caps.resolutions.includes('720p')
          ? '720p'
          : caps.resolutions[0],
    ...(ignoresRatio ? {} : { aspect_ratio: typeof ratio === 'string' ? ratio : '16:9' }),
    sound:
      typeof sound === 'boolean'
        ? sound
        : caps.audioMode === 'always' || ESTIMATE_SOUND_ON_MODELS.includes(model),
  };
}
