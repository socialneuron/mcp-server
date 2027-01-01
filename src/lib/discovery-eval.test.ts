import { describe, it, expect } from 'vitest';
import { TOOL_CATALOG, searchTools } from './tool-catalog.js';
import { hasScope } from '../auth/scopes.js';
import { HIDDEN_FAILING_TOOLS } from './tool-profile.js';
import { runDiscoveryEval, THRESHOLDS } from '../../scripts/eval-mcp-discovery.mjs';

describe('search_tools frozen discovery benchmark', () => {
  const report = runDiscoveryEval({
    TOOL_CATALOG,
    searchTools,
    hasScope,
    hiddenTools: HIDDEN_FAILING_TOOLS,
  });

  it('meets dev split retrieval targets', () => {
    expect(report.dev.top1).toBeGreaterThanOrEqual(THRESHOLDS.dev.top1);
    expect(report.dev.top3).toBeGreaterThanOrEqual(THRESHOLDS.dev.top3);
    expect(report.dev.mrr).toBeGreaterThanOrEqual(THRESHOLDS.dev.mrr);
  });

  it('meets held-out split retrieval targets', () => {
    expect(report.heldOut.top1).toBeGreaterThanOrEqual(THRESHOLDS.heldOut.top1);
    expect(report.heldOut.top3).toBeGreaterThanOrEqual(THRESHOLDS.heldOut.top3);
    expect(report.heldOut.mrr).toBeGreaterThanOrEqual(THRESHOLDS.heldOut.mrr);
  });

  it('preserves exact-name, destructive-non-promotion, scope, and bare-capability invariants', () => {
    expect(report.exactMisses).toEqual([]);
    expect(report.destructiveViolations).toEqual([]);
    expect(report.scopeMisses).toEqual([]);
    expect(report.bareCapabilityMisses).toEqual([]);
  });
});
