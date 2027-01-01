/**
 * One bridge for every view: MCP Apps (`App` from @modelcontextprotocol/ext-apps) first,
 * `window.openai` (Apps SDK hosts) when the MCP Apps result never arrives.
 *
 * Dependency-free on purpose: each view passes in its own `App` instance, so this file
 * builds against whichever ext-apps version that view pins.
 */
export interface ToolResultLike {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
  /** For the view only, never the model: the calendar's picture references travel here. */
  _meta?: Record<string, unknown>;
}

export interface HostContextLike {
  theme?: string;
  safeAreaInsets?: { top: number; right: number; bottom: number; left: number };
}

/** The part of ext-apps `App` the views use. Typed loosely so 1.x and 2.x both fit. */
export interface AppLike {
  connect(): unknown;
  ontoolresult?: unknown;
  onteardown?: unknown;
  onhostcontextchanged?: unknown;
  getHostContext?: () => unknown;
  callServerTool(request: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
  sendMessage?: (message: {
    role: 'user';
    content: Array<{ type: 'text'; text: string }>;
  }) => Promise<unknown>;
  openLink?: (request: { url: string }) => Promise<unknown>;
}

interface OpenAiGlobal {
  toolOutput?: unknown;
  /** The `_meta` of the same result: references meant for the view, never for the model. */
  toolResponseMetadata?: unknown;
  callTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  sendFollowUpMessage?: (request: { prompt: string }) => Promise<unknown>;
  openExternal?: (request: { href: string }) => unknown;
}

export interface HostBridgeOptions {
  /**
   * Every tool result the host delivers, from either bridge. Return `false` when the
   * result was not this view's payload (malformed, an error, another tool's): the bridge
   * then keeps waiting, so the timeout guidance still appears.
   */
  onResult(result: ToolResultLike): boolean | void;
  onHostContext?(context: HostContextLike): void;
  /** No payload arrived in time (or the host refused the connection). Show guidance, not a spinner. */
  onTimeout(): void;
  /** The host is closing the view. The bridge is disposed straight after this returns. */
  onTeardown?(): void;
  timeoutMs?: number;
  /** Allow one completion when Apps SDK picture access arrives separately. */
  allowLatePrivateImageMetadata?: boolean;
}

export interface HostBridge {
  /** Rejects with `host_unavailable` when no host route exists or the view was torn down. */
  callTool(name: string, args: Record<string, unknown>): Promise<ToolResultLike>;
  /**
   * Hand a message to the chat. True when the host accepted it. Hosts differ: ChatGPT and
   * Claude send it at once, Grok fills the composer and waits. Callers must not promise
   * either, and every prompt must ask the assistant to wait for confirmation.
   *
   * The same text is never with the host twice at once: a repeat while the first hand-off
   * is still pending shares its answer. A refusal is final: no second route is tried.
   */
  prefillChat(text: string): Promise<boolean>;
  /** Open a link through the host. False when no host route worked or the host refused. */
  openLink(url: string): Promise<boolean>;
  dispose(): void;
}

/**
 * Shown after a chat hand-off. Some hosts (ChatGPT, Claude) send the message at once;
 * others (Grok) fill the composer and wait. The copy is true for both.
 */
export const PREFILL_NOTICE =
  'Requested in chat (if waiting in your composer, review and press Send). Nothing changes until you confirm.';
export const PREFILL_PENDING = 'Requesting in chat…';
export const PREFILL_FAILED =
  'This host could not pass the request to chat. Copy this request into chat yourself:';
export const LOADING_TIMEOUT_MESSAGE =
  'No data arrived from the host. Ask in chat to open this view again, or read the text summary above.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function openAi(): OpenAiGlobal | undefined {
  const candidate = (globalThis as { openai?: unknown }).openai;
  return isRecord(candidate) ? (candidate as OpenAiGlobal) : undefined;
}

/**
 * One shape for both hosts, with nothing trusted that was not checked. MCP hosts wrap the
 * payload; Apps SDK hosts hand over the structured payload bare. A bare payload may have
 * its own `content` field, so only a `content` list marks a wrapped result.
 */
function asResult(value: unknown): ToolResultLike {
  if (!isRecord(value)) return {};
  const wrapped =
    'structuredContent' in value || 'isError' in value || Array.isArray(value.content);
  if (!wrapped) return { structuredContent: value };
  const result: ToolResultLike = {};
  if (isRecord(value.structuredContent)) result.structuredContent = value.structuredContent;
  if (Array.isArray(value.content)) {
    result.content = value.content
      .filter(
        (block): block is Record<string, unknown> =>
          isRecord(block) && typeof block.type === 'string'
      )
      .map(block =>
        typeof block.text === 'string'
          ? { type: block.type as string, text: block.text }
          : { type: block.type as string }
      );
  }
  if (isRecord(value._meta)) result._meta = value._meta;
  // Any truthy marker is an error: a malformed flag must not read as success.
  if (value.isError) result.isError = true;
  return result;
}

function failed(value: unknown): boolean {
  return isRecord(value) && Boolean(value.isError);
}

/**
 * The Apps SDK may announce a private picture before its view-only access. Match the
 * job only, leaving URL validation to the picture loader. Never hand that loader a
 * different job's metadata or let it fall back to an unchecked second global read.
 */
function privateImageAccess(
  result: ToolResultLike,
  fallback: unknown
): 'pending' | 'ready' | 'closed' | undefined {
  const data = result.structuredContent;
  if (!isRecord(data) || !isRecord(data.preview) || !('signed_url' in data)) return undefined;
  // A public or link-only picture never needs another picture's global access.
  if (
    result.isError ||
    data.preview.status !== 'available' ||
    data.r2_key !== null ||
    data.signed_url !== null ||
    typeof data.job_id !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(data.job_id)
  )
    return 'closed';

  const inline = result._meta;
  result._meta = {};
  if (typeof data.expires_at !== 'string' || !(Date.parse(data.expires_at) > Date.now()))
    return 'closed';
  for (const meta of [inline, fallback]) {
    if (!isRecord(meta)) continue;
    const envelopes = [meta.mcp_tool_result, meta.call_tool_result].filter(isRecord);
    if (
      meta.status === 'failed' ||
      meta.status === 'error' ||
      meta.isError ||
      envelopes.some(failed)
    )
      return 'closed';
    const wrapped = envelopes.find(item => item._meta);
    const source = wrapped ? wrapped._meta : meta;
    const access = isRecord(source) && source.image_access;
    if (
      isRecord(access) &&
      access.job_id === data.job_id &&
      typeof access.url === 'string' &&
      access.url.trim()
    ) {
      result._meta = meta;
      return 'ready';
    }
  }
  return 'pending';
}

/** A stable fingerprint of a host payload, or undefined when it cannot be compared. */
function fingerprint(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

export function createHostBridge(app: AppLike, options: HostBridgeOptions): HostBridge {
  let connected = false;
  let delivered = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Once the MCP Apps route has delivered a result or an explicit error, it owns results:
  // `window.openai.toolOutput` is fallback-only and must not put an earlier dashboard back.
  let mcpDelivered = false;
  // The Apps SDK re-announces its globals whenever any of them changes (theme, layout).
  // The payload already taken is not a new result.
  let takenOpenAiOutput: string | undefined;
  let waitingForImageAccess = false;
  const chatInFlight = new Map<string, Promise<boolean>>();

  const onGlobals = () => {
    deliverOpenAiOutput();
  };
  const dispose = () => {
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('openai:set_globals', onGlobals);
    }
  };

  /** True when the view took the result. A refused result leaves the timeout running. */
  const deliver = (result: ToolResultLike): boolean => {
    if (disposed) return false;
    if (options.onResult(result) === false) return false;
    delivered = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    return true;
  };
  function deliverOpenAiOutput(): boolean {
    if (disposed || mcpDelivered) return false;
    const host = openAi();
    const output = host?.toolOutput;
    if (!isRecord(output)) return false;
    const print = fingerprint(output);
    const repeated = print === takenOpenAiOutput;
    if (print === undefined || (repeated && !waitingForImageAccess)) return false;
    const result = asResult(output);
    const meta = host?.toolResponseMetadata;
    const access = options.allowLatePrivateImageMetadata
      ? privateImageAccess(result, meta)
      : undefined;
    if (repeated) {
      waitingForImageAccess = access === 'pending';
      if (access !== 'ready') return false;
    }
    if (access === undefined && !result._meta && isRecord(meta)) result._meta = meta;
    if (!deliver(result)) return false;
    waitingForImageAccess = access === 'pending';
    takenOpenAiOutput = print;
    return true;
  }
  const giveUp = () => {
    if (disposed || delivered) return;
    if (!deliverOpenAiOutput()) options.onTimeout();
  };

  // Handlers go on before connect(): a host may deliver or tear down immediately.
  app.onteardown = () => {
    try {
      if (!disposed) options.onTeardown?.();
    } finally {
      // Nothing is delivered, called or handed to chat for a view the host has closed.
      dispose();
    }
    return {};
  };
  app.ontoolresult = (result: unknown) => {
    if (disposed) return;
    const normalized = asResult(result);
    // An explicit MCP error is authoritative even when the view refuses it on initial load
    // to keep timeout guidance alive: cached window.openai.toolOutput must never take over.
    if (normalized.isError) mcpDelivered = true;
    if (deliver(normalized)) mcpDelivered = true;
  };
  app.onhostcontextchanged = (context: unknown) => {
    // Theme and insets only. A context change never carries a tool result.
    if (!disposed) options.onHostContext?.((isRecord(context) ? context : {}) as HostContextLike);
  };

  let connecting: unknown;
  try {
    connecting = app.connect();
  } catch (error) {
    connecting = Promise.reject(error);
  }
  // A rejected connect() is handled here, so it never becomes an unhandled rejection.
  Promise.resolve(connecting).then(
    () => {
      if (disposed) return;
      connected = true;
      const context = app.getHostContext?.();
      if (isRecord(context)) options.onHostContext?.(context as HostContextLike);
    },
    () => {
      // No MCP Apps host. An Apps SDK host may still hold the payload.
      giveUp();
    }
  );

  // A host may have torn the view down inside connect(): then nothing is armed.
  if (!disposed) {
    // Deferred one microtask: the caller's module finishes its own setup (for example
    // mounting the controller its onResult uses) before a payload that is already there lands.
    const deliverInitial = () => {
      if (!disposed && !delivered) deliverOpenAiOutput();
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(deliverInitial);
    else void Promise.resolve().then(deliverInitial);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('openai:set_globals', onGlobals);
    }
    if (typeof setTimeout === 'function') {
      timer = setTimeout(giveUp, options.timeoutMs ?? 3000);
    }
  }

  async function sendToChat(text: string): Promise<boolean> {
    try {
      if (connected && typeof app.sendMessage === 'function') {
        // The connected host answers for itself. A refusal is not retried on another route.
        return !failed(await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] }));
      }
      const followUp = openAi()?.sendFollowUpMessage;
      if (typeof followUp === 'function') return !failed(await followUp({ prompt: text }));
    } catch {
      return false;
    }
    return false;
  }

  return {
    async callTool(name, args) {
      if (disposed) throw new Error('host_unavailable');
      let raw: unknown;
      if (connected) {
        raw = await app.callServerTool({ name, arguments: args });
      } else {
        const callTool = openAi()?.callTool;
        if (typeof callTool !== 'function') throw new Error('host_unavailable');
        raw = await callTool(name, args);
      }
      // A result that lands after teardown belongs to no view.
      if (disposed) throw new Error('host_unavailable');
      return asResult(raw);
    },
    prefillChat(text) {
      if (disposed) return Promise.resolve(false);
      const inFlight = chatInFlight.get(text);
      if (inFlight) return inFlight;
      const attempt = sendToChat(text).finally(() => chatInFlight.delete(text));
      chatInFlight.set(text, attempt);
      return attempt;
    },
    async openLink(url) {
      if (disposed) return false;
      try {
        if (connected && typeof app.openLink === 'function') {
          // As with chat: a refusal by the connected host is final.
          return !failed(await app.openLink({ url }));
        }
        const openExternal = openAi()?.openExternal;
        if (typeof openExternal === 'function') return !failed(await openExternal({ href: url }));
      } catch {
        return false;
      }
      return false;
    },
    dispose,
  };
}

/** Follow the host's theme and keep content clear of a phone's notch and home bar. */
export function applyHostContext(context: HostContextLike | undefined, basePadding = 16): void {
  if (!context || typeof document === 'undefined') return;
  if (context.theme === 'dark' || context.theme === 'light') {
    document.documentElement.style.colorScheme = context.theme;
    document.documentElement.dataset.theme = context.theme;
  }
  const insets = context.safeAreaInsets;
  if (insets) {
    for (const side of ['top', 'right', 'bottom', 'left'] as const) {
      const raw = Number(insets[side]);
      const safe = Number.isFinite(raw) ? raw : 0;
      const name = `padding${side[0].toUpperCase()}${side.slice(1)}` as
        'paddingTop' | 'paddingRight' | 'paddingBottom' | 'paddingLeft';
      document.documentElement.style.setProperty(`--safe-${side}`, `${safe}px`);
      document.body.style[name] = `calc(${basePadding}px + ${safe}px)`;
    }
  }
}

/**
 * Hand a request to chat and say what happened in `status`. The host may send it at once
 * or leave it in the composer, so `text` must itself ask the assistant to wait for
 * confirmation. When the host has no route, the request is shown to copy; nothing spins.
 */
export async function draftInChat(
  bridge: HostBridge,
  text: string,
  status: { textContent: string | null }
): Promise<boolean> {
  status.textContent = PREFILL_PENDING;
  const ok = await bridge.prefillChat(text);
  status.textContent = ok ? PREFILL_NOTICE : `${PREFILL_FAILED} ${text}`;
  return ok;
}

export interface ProposalStatus {
  /** True while the host still holds the hand-off. */
  pending: boolean;
  message: string;
}

export interface ProposalLedger {
  get(key: string): ProposalStatus | undefined;
  /**
   * Hand one proposal to chat. Resolves false without calling the host when the same
   * proposal is still pending, so a control that is redrawn cannot send it twice.
   */
  send(key: string, text: string): Promise<boolean>;
  /** Forget every proposal. One still with the host reports to nobody when it settles. */
  reset(): void;
}

/**
 * The state of a view's chat proposals, kept outside the DOM so it survives a redraw.
 * `onChange` is told which proposal changed; the view updates whatever shows it now.
 */
export function createProposalLedger(
  send: (text: string) => Promise<boolean>,
  onChange: (key: string) => void
): ProposalLedger {
  const entries = new Map<string, ProposalStatus>();
  let generation = 0;
  return {
    get: key => entries.get(key),
    async send(key, text) {
      if (entries.get(key)?.pending) return false;
      const mine = generation;
      entries.set(key, { pending: true, message: PREFILL_PENDING });
      onChange(key);
      let ok = false;
      try {
        ok = await send(text);
      } catch {
        ok = false;
      }
      if (mine !== generation) return ok;
      entries.set(key, {
        pending: false,
        message: ok ? PREFILL_NOTICE : `${PREFILL_FAILED} ${text}`,
      });
      onChange(key);
      return ok;
    },
    reset() {
      generation++;
      entries.clear();
    },
  };
}
