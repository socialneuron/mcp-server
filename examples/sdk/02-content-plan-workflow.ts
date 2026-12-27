/**
 * Full content planning workflow: create plan → review → preview schedule → send for approval.
 *
 * Run: npx tsx examples/sdk/02-content-plan-workflow.ts
 */

import { SocialNeuron } from '@socialneuron/sdk';

const sn = new SocialNeuron({
  apiKey: process.env.SOCIALNEURON_API_KEY!,
});

// The plan is saved to this project, and the later steps need it too.
const project_id = process.env.SOCIALNEURON_PROJECT_ID!;

// 1. Create a weekly content plan
console.log('Creating content plan...');
const plan = await sn.plans.create({
  topic: 'AI tools for small businesses',
  platforms: ['youtube', 'tiktok', 'linkedin'],
  days: 7,
  project_id,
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

// 3. Preview the schedule. Do this before step 4: once a plan is waiting for approval,
//    scheduling returns an error until at least one post is approved.
const preview = await sn.plans.schedule(planId, { project_id, auto_slot: true, dry_run: true });
console.log('Schedule preview:', preview.data);

// 4. Send every post for approval. Approve them in the app, then call
//    sn.plans.schedule again without dry_run to schedule the approved posts.
await sn.plans.submitForApproval(planId, { project_id });
console.log('Plan sent for approval');
