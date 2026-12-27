/**
 * Generate content for one platform, then adapt it for others.
 *
 * Run: npx tsx examples/sdk/05-cross-platform-adapt.ts
 */

import { SocialNeuron } from '@socialneuron/sdk';

const sn = new SocialNeuron({
  apiKey: process.env.SOCIALNEURON_API_KEY!,
});

// 1. Generate original content for YouTube
console.log('Generating YouTube script...');
const original = await sn.content.generate({
  prompt: 'Why every business needs an AI content strategy in 2026',
  platform: 'youtube',
  content_type: 'script',
});

const { text: script } = original.data as { text: string };
console.log('Original script:', script);

// 2. Adapt for other platforms
console.log('\nAdapting for TikTok, LinkedIn, and Twitter...');
for (const target_platform of ['tiktok', 'linkedin', 'twitter'] as const) {
  const adapted = await sn.content.adapt({
    content: script,
    source_platform: 'youtube',
    target_platform,
  });
  console.log(`\n=== ${target_platform} ===`);
  console.log(adapted.data);
}
