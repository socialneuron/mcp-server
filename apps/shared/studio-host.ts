import {
  applyHostContext,
  createHostBridge,
  type AppLike,
  type HostContextLike,
  type ToolResultLike,
} from './host-bridge.js';

type TextMessage = { content: Array<{ type: 'text'; text: string }> };

/** What the Studio views ask of their host, whichever route answers. */
export interface StudioHost {
  callServerTool(request: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
  sendMessage(request: TextMessage & { role: 'user' }): Promise<unknown>;
  openLink(request: { url: string }): Promise<unknown>;
  updateModelContext(request: TextMessage): Promise<unknown>;
}
export interface StudioApp extends AppLike {
  updateModelContext?: (request: TextMessage) => Promise<unknown>;
}

/** A tool can still be working when its card opens, so the wait is longer than a redraw. */
const PATIENCE_MS = 12_000;

/**
 * Connects a Studio view to ChatGPT, Claude or Grok through the shared bridge, so a result that
 * only reaches `window.openai` is still shown and a silent host never leaves "Loading" behind.
 */
export function connectStudioView(
  app: StudioApp,
  view: { accept(result: ToolResultLike): void; dispose(): void; silent: string }
): StudioHost {
  const say = (text: string) => view.accept({ isError: true, content: [{ type: 'text', text }] });
  const bridge = createHostBridge(app, {
    onResult: result => view.accept(result),
    onHostContext: (context: HostContextLike) => applyHostContext(context, 14),
    onTimeout: () => say(view.silent),
    onTeardown: () => view.dispose(),
    timeoutMs: PATIENCE_MS,
    allowLatePrivateImageMetadata: true,
  });
  return {
    callServerTool: request => bridge.callTool(request.name, request.arguments),
    async sendMessage(request) {
      return { isError: !(await bridge.prefillChat(request.content.map(c => c.text).join('\n'))) };
    },
    async openLink({ url }) {
      if (!(await bridge.openLink(url))) throw new Error('host_refused');
      return {};
    },
    async updateModelContext(request) {
      return app.updateModelContext?.(request);
    },
  };
}
