import { toolError } from './tool-error.js';

/**
 * Multi-slide posts publish on Instagram only: `schedule_post` refuses them for
 * every other platform. The carousel tools still accept the other platform names,
 * so older clients get this explanation instead of a schema error, but they
 * must answer with it before anything is generated or charged.
 */
const PLATFORM_NAMES: Record<string, string> = {
  linkedin: 'LinkedIn',
  tiktok: 'TikTok',
  x: 'X',
};

export const CAROUSEL_PLATFORM_DESCRIPTION =
  'Target platform. Only instagram (the default) can be published as a multi-slide post. ' +
  'linkedin, tiktok and x are refused before any credits are used.';

/** The refusal for a carousel that could not be published, or null to continue. */
export function carouselPlatformRefusal(platform: string | undefined) {
  if (!platform || platform === 'instagram') return null;
  const name = PLATFORM_NAMES[platform] ?? platform;
  return toolError(
    'validation_error',
    `Social Neuron can't publish a multi-slide post to ${name}, so nothing was generated and no credits were used. ` +
      'Tell the user, then let them choose: an Instagram carousel (platform instagram), ' +
      `or a single post for ${name} instead. ` +
      'If they only want slides to upload themselves, call this tool again without platform.'
  );
}
