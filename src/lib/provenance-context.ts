/**
 * Execution-local provenance tracking for idempotent replay authorization.
 *
 * Stored in its own AsyncLocalStorage separate from `requestContext` so nested
 * executions preserve HTTP `creditsUsed` / `assetsGenerated` counters (`budget.ts`)
 * and never fabricate HTTP context presence in stdio mode (`supabase.ts`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type KnownExecutionProvenance =
  { kind: 'project-scoped'; projectIds: readonly string[] } | { kind: 'project-independent' };

export type ExecutionProvenance = KnownExecutionProvenance | { kind: 'unknown'; reason: string };

export interface CollectorOptions {
  expectedWrapperProjectId?: string;
  explicitToolProjectIndependent?: boolean;
}

export class ExecutionProvenanceCollector {
  private readonly projectIds = new Set<string>();
  private readonly unknownReasons = new Set<string>();
  private explicitProjectIndependent: boolean;
  private sawNullDefault = false;
  private readonly expectedWrapperProjectId?: string;

  constructor(options: CollectorOptions = {}) {
    this.expectedWrapperProjectId = options.expectedWrapperProjectId;
    this.explicitProjectIndependent = Boolean(options.explicitToolProjectIndependent);
  }

  /** Record a project ID resolved or transmitted during the active execution. */
  recordProject(projectId: string): void {
    if (!projectId) return;
    this.projectIds.add(projectId);
    if (this.expectedWrapperProjectId && projectId !== this.expectedWrapperProjectId) {
      this.unknownReasons.add('wrapper_execute_mismatch');
    }
  }

  /**
   * Mark an explicitly audited project-independent operation (never clears
   * unresolved default-null or unknown reasons from other operations).
   */
  recordProjectIndependentOperation(): void {
    this.explicitProjectIndependent = true;
  }

  /** Record that `getDefaultProjectId()` returned null (0, multi, or lookup failure). */
  markNullDefault(): void {
    this.sawNullDefault = true;
  }

  /** Poison provenance with a non-replayable reason. */
  markUnknown(reason: string): void {
    this.unknownReasons.add(reason || 'unknown');
  }

  /** Merge frozen provenance from a nested cache hit, fresh run, or known settlement. */
  mergeProvenance(provenance: ExecutionProvenance): void {
    if (provenance.kind === 'unknown') {
      this.unknownReasons.add(provenance.reason || 'nested_unknown');
      return;
    }
    if (provenance.kind === 'project-scoped') {
      for (const projectId of provenance.projectIds) {
        this.recordProject(projectId);
      }
      return;
    }
    this.recordProjectIndependentOperation();
  }

  /** Merge live observations from a child collector before propagation/unwind (even on throw). */
  mergePartialFromChild(child: ExecutionProvenanceCollector): void {
    for (const reason of child.unknownReasons) {
      this.unknownReasons.add(reason);
    }
    const childFrozen = child.freeze();
    if (childFrozen.kind === 'unknown') {
      this.unknownReasons.add(childFrozen.reason || 'nested_unknown');
    }
    if (child.sawNullDefault) {
      this.sawNullDefault = true;
    }
    for (const projectId of child.projectIds) {
      this.recordProject(projectId);
    }
    if (
      child.projectIds.size === 0 &&
      child.expectedWrapperProjectId &&
      !child.sawNullDefault &&
      child.unknownReasons.size === 0
    ) {
      this.recordProject(child.expectedWrapperProjectId);
    }
    if (
      child.explicitProjectIndependent &&
      child.projectIds.size === 0 &&
      child.unknownReasons.size === 0 &&
      !child.sawNullDefault
    ) {
      this.explicitProjectIndependent = true;
    }
  }

  freeze(): ExecutionProvenance {
    if (this.unknownReasons.size > 0) {
      return { kind: 'unknown', reason: [...this.unknownReasons].sort().join(',') };
    }
    if (this.projectIds.size > 0) {
      return { kind: 'project-scoped', projectIds: [...this.projectIds].sort() };
    }
    if (this.expectedWrapperProjectId) {
      if (this.sawNullDefault) {
        return { kind: 'unknown', reason: 'null_default_without_project' };
      }
      return { kind: 'project-scoped', projectIds: [this.expectedWrapperProjectId] };
    }
    if (this.explicitProjectIndependent && !this.sawNullDefault) {
      return { kind: 'project-independent' };
    }
    return {
      kind: 'unknown',
      reason: this.sawNullDefault ? 'null_default_without_project' : 'no_provenance_recorded',
    };
  }
}

export const provenanceContext = new AsyncLocalStorage<ExecutionProvenanceCollector>();

export function getActiveProvenanceCollector(): ExecutionProvenanceCollector | undefined {
  return provenanceContext.getStore();
}
