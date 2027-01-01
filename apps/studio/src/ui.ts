import { PREFILL_NOTICE, PREFILL_FAILED } from '../../shared/host-bridge.js';
import { h } from '../../post-review/src/post.js';

export interface Bridge {
  callServerTool(request: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
  sendMessage(request: {
    role: 'user';
    content: Array<{ type: 'text'; text: string }>;
  }): Promise<unknown>;
  openLink(request: { url: string }): Promise<unknown>;
}
export type Result = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string }>;
};
export type Notice = { text: string; bad?: boolean; announceOnly?: boolean } | null;
export interface View {
  accept(result: Result): void;
  dispose(): void;
}

/** Server errors arrive as a structured message, mirrored as JSON in the text. */
export function errorText(result: Result, fallback: string): string {
  const shown = result.content?.find(part => part.type === 'text' && part.text)?.text;
  let error = result.structuredContent?.error;
  if (!error && shown) {
    try {
      error = JSON.parse(shown);
    } catch {
      return shown;
    }
  }
  const message = (error as { message?: unknown } | undefined)?.message;
  return typeof message === 'string' && message ? message : fallback;
}

/** Asks the chat to do the work, so nothing is written or spent from a view without the chat. */
export async function say(bridge: Bridge, text: string): Promise<Notice> {
  try {
    const answer = (await bridge.sendMessage({
      role: 'user',
      content: [{ type: 'text', text }],
    })) as Result | undefined;
    if (answer && !answer.isError) return { text: PREFILL_NOTICE };
  } catch {
    // Same answer as a refusal.
  }
  return { text: PREFILL_FAILED + ' ' + text, bad: true };
}

/** Draws the page again and puts the keyboard back where it was, or where it was sent. */
export function draw(
  root: HTMLElement,
  body: Array<Node | null | false>,
  notice: Notice,
  focus?: string
) {
  const active = document.activeElement as HTMLElement | null;
  const wanted = document.hasFocus()
    ? (focus ?? (root.contains(active) ? active?.dataset.focus : undefined))
    : undefined;
  // The status line stays on the page, so a screen reader hears each change to it.
  let status = root.querySelector<HTMLElement>(':scope > .notice');
  if (!status) root.replaceChildren((status = h('p', { role: 'status' })));
  for (const node of [...root.childNodes]) if (node !== status) node.remove();
  status.before(...body.filter((node): node is Node => !!node));
  status.className = `notice ${notice?.bad ? 'warn' : notice?.announceOnly ? 'announce-only' : ''}`;
  const message = notice?.text ?? '';
  if (status.textContent !== message) status.textContent = message;
  if (!wanted) return;
  [...root.querySelectorAll<HTMLElement>('[data-focus]')]
    .find(node => node.dataset.focus === wanted)
    ?.focus();
}
