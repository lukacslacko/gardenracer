// Tiny DOM helpers for the HUD. Owner: camera-input-hud.

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  html?: string,
  parent?: HTMLElement,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (html !== undefined) el.innerHTML = html;
  if (parent) parent.appendChild(el);
  return el;
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

/** <kbd> chips for a list of key names. */
export function kbds(keys: string[]): string {
  return keys.map((k) => `<kbd>${esc(k)}</kbd>`).join('');
}

/** Toggle a class only when the state changes (avoids style recalcs). */
export function setClass(el: Element, cls: string, on: boolean): void {
  if (el.classList.contains(cls) !== on) el.classList.toggle(cls, on);
}

/** Button that never keeps keyboard focus after a pointer click (so Space = handbrake doesn't re-click it). */
export function button(className: string, html: string, onClick: () => void, parent?: HTMLElement, title?: string): HTMLButtonElement {
  const b = h('button', className, html, parent);
  b.type = 'button';
  if (title) {
    b.title = title;
    b.setAttribute('aria-label', title);
  }
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
    if (e.detail > 0) b.blur();
  });
  return b;
}
