/** The way forward when a media link is refused: another link, or the same one again, does not help. */
export const UPLOAD_THE_FILE_HINT =
  'Upload the file itself instead of the link: send it to upload_media as file_data (up to 10MB), ' +
  'or ask the user to add it in the Social Neuron app under Assets.';

/** Close an upstream message so the next sentence does not run into it. */
export function endSentence(text: string): string {
  return /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
}
