// A list row that acts as a button. A real <button> would bring Obsidian's button height and
// centering; this keeps the keyboard and screen reader behaviour of one.

export function rowButton(parent: HTMLElement, cls: string, onActivate: () => void): HTMLElement {
  const el = parent.createDiv({ cls, attr: { role: "button", tabindex: "0" } });
  el.addEventListener("click", onActivate);
  el.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    ev.preventDefault();
    onActivate();
  });
  return el;
}

/** Empty and refill a scrolling list without losing the place. */
export function redraw(el: HTMLElement, draw: () => void): void {
  const top = el.scrollTop;
  el.empty();
  draw();
  el.scrollTop = top;
}
