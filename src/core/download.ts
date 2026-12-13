/** Trigger a local download from a button click. Keep the URL alive until the browser has picked it up. */
export function downloadJSON(name: string, data: unknown): void {
  const json = typeof data === 'string' ? data : JSON.stringify(data);
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name.replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 120) + '.json';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
