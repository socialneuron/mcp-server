/**
 * Full content planning workflow: create plan → review → send for approval → preview schedule.
 *
 * Run: npx tsx examples/sdk/02-content-plan-workflow.ts
 */

import { SocialNeuron } from '@socialneuron/sdk';

const sn = new SocialNeuron({
  apiKey: process.env.SOCIALNEURON_API_KEY!,
});

// 1. Create a weekly content plan
console.log('Creating content plan...');
const plan = await sn.plans.create({
  topic: 'AI tools for small businesses',
  platforms: ['youtube', 'tiktok', 'linkedin'],
  days: 7,
  project_id: process.env.SOCIALNEURON_PROJECT_ID!, // the plan is saved to this project
});

type Plan = {
  plan_id: string;
  posts: Array<{ id: string; day?: number; platform: string; title?: string }>;
};
const { plan_id: planId, posts } = plan.data as Plan;
console.log(`Plan created: ${planId}`);

// 2. Review the plan
for (const post of posts) {
  console.log(`  Day ${post.day} | ${post.platform} | ${post.title}`);
}

// 3. Send every post for approval, then approve them in the app
await sn.plans.submitForApproval(planId);
console.log('Plan sent for approval');

// 4. Preview the schedule. Remove dry_run, after approval, to schedule the posts.
const preview = await sn.plans.schedule(planId, { auto_slot: true, dry_run: true });
console.log('Schedule preview:', preview.data);
