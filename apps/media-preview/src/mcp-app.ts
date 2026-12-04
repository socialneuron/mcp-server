import { App } from '@modelcontextprotocol/ext-apps';
import { mountMediaPreview } from './preview.js';

const app = new App({ name: 'Social Neuron image preview', version: '1.0.0' });
const controller = mountMediaPreview(app, {
  image: document.getElementById('preview') as HTMLImageElement,
  status: document.getElementById('status')!,
  expiry: document.getElementById('expiry')!,
  open: document.getElementById('open') as HTMLButtonElement,
  refresh: document.getElementById('refresh') as HTMLButtonElement,
});
app.ontoolresult = result => controller.acceptResult(result);
app.onteardown = async () => {
  controller.dispose();
  return {};
};
window.addEventListener('pagehide', () => controller.dispose(), { once: true });
app.connect().catch(() => {
  controller.dispose();
  document.getElementById('status')!.textContent =
    'This preview could not connect to the host. Use the image link in chat.';
});
