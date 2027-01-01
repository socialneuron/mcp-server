import { App } from '@modelcontextprotocol/ext-apps';
import { connectStudioView } from '../../shared/studio-host.js';
import { mountCalendar } from './calendar.js';
import { mountGeneration } from './generation.js';
import { mountPicture } from './picture.js';
import { mountResults } from './results.js';
import { draw, errorText, type Result, type View } from './ui.js';

const root = document.getElementById('app')!;
let view: View | null = null;

/** The Studio views share one file, so the first answer says which one this is. */
function pick(data: Record<string, unknown> | undefined): View | null {
  if (!data) return null;
  if ('generation' in data) return mountGeneration(host, root);
  if ('start_date' in data) return mountCalendar(host, root);
  if ('platform_totals' in data) return mountResults(host, root);
  if ('preview' in data) return mountPicture(host, root);
  return null;
}
function accept(result: Result) {
  view ??= result.isError ? null : pick(result.structuredContent);
  if (view) return view.accept(result);
  // A picture that is still being made answers in words only: that is news, not a fault.
  draw(root, [], {
    text: errorText(result, 'This could not be shown here. The answer is in the chat.'),
    bad: !!result.isError,
  });
}

const host = connectStudioView(new App({ name: 'Social Neuron', version: '1.0.0' }), {
  accept: result => accept(result as Result),
  dispose: () => view?.dispose(),
  silent: 'Nothing reached this view. The answer is in the chat, or ask there to open it again.',
});
draw(root, [], { text: 'Loading' });
