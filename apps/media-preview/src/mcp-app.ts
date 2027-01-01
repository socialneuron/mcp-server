import { App } from '@modelcontextprotocol/ext-apps';
import { connectMediaPreview } from './preview.js';

const app = new App({ name: 'Social Neuron image preview', version: '1.1.0' });

// Mounts the controller first, then the host bridge: see connectMediaPreview.
const preview = connectMediaPreview(app, {
  original: document.getElementById('original') as HTMLInputElement,
  image: document.getElementById('preview') as HTMLImageElement,
  status: document.getElementById('status')!,
  expiry: document.getElementById('expiry')!,
  open: document.getElementById('open') as HTMLButtonElement,
  refresh: document.getElementById('refresh') as HTMLButtonElement,
  review: document.getElementById('review') as HTMLButtonElement,
  dimensions: document.getElementById('dimensions')!,
  request: document.getElementById('request')!,
  handoff: document.getElementById('handoff') as HTMLButtonElement,
  cancel: document.getElementById('cancel') as HTMLButtonElement,
  note: document.getElementById('note')!,
  link: document.getElementById('link') as HTMLAnchorElement,
});
window.addEventListener('pagehide', () => preview.dispose(), { once: true });
