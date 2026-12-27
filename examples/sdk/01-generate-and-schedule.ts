/**
 * Generate a video, wait for completion, and schedule it to multiple platforms.
 *
 * Run: npx tsx examples/sdk/01-generate-and-schedule.ts
 * Requires: @socialneuron/sdk, SOCIALNEURON_API_KEY env var
 */

import { SocialNeuron } from '@socialneuron/sdk';

const sn = new SocialNeuron({
  apiKey: process.env.SOCIALNEURON_API_KEY!,
});

// 1. Generate a video
console.log('Generating video...');
const video = await sn.content.generateVideo({
  prompt: 'A timelapse of a sunrise over mountains with fog',
  model: 'veo3-fast',
  aspect_ratio: '9:16',
});

// 2. Wait for completion (polls automatically with exponential backoff)
const { jobId } = video.data as { jobId: string };
console.log(`Job ${jobId} started, waiting...`);
const result = await sn.jobs.waitForCompletion(jobId);
if (result.data.status !== 'completed' || !result.data.result_url) {
  throw new Error(`Video job ${result.data.status}: ${result.data.error ?? 'no result URL'}`);
}
console.log('Video ready:', result.data.result_url);

// 3. Schedule to platforms. TikTok also needs platform_metadata.tiktok.privacy_status.
const post = await sn.posts.schedule({
  job_id: jobId,
  caption: 'Morning views #sunrise #nature #timelapse',
  title: 'Sunrise Timelapse',
  platforms: ['youtube', 'instagram'],
  schedule_at: new Date(Date.now() + 3600_000).toISOString(), // 1 hour from now
});

console.log('Post scheduled:', post.data);
