type Size = { width: number; height: number };

// Virtualized rows lose their DOM. Restore the image's proportions before the new row is measured.
const sizes = new Map<string, Size>();
const watched = new WeakSet<HTMLImageElement>();

function applySize(img: HTMLImageElement, { width, height }: Size) {
  const scale = Math.min(1, 240 / width, 180 / height);
  img.style.setProperty('--preview-width', `${width * scale}px`);
  img.style.setProperty('--preview-ratio', `${width} / ${height}`);
}

function rememberSize(img: HTMLImageElement) {
  if (!img.naturalWidth || !img.naturalHeight) return;
  const size = { width: img.naturalWidth, height: img.naturalHeight };
  sizes.set(img.src, size);
  if (sizes.size > 512) sizes.delete(sizes.keys().next().value!);
  applySize(img, size);
}

export function prepareImagePreviews(root: HTMLElement) {
  for (const img of root.querySelectorAll<HTMLImageElement>('.chat-body .md img, .chat-body .generated-images img, .chat-body .user-images img')) {
    if (!img.getAttribute('src')) continue;
    const size = sizes.get(img.src);
    if (size) applySize(img, size);
    if (img.complete) rememberSize(img);
    if (!watched.has(img)) {
      watched.add(img);
      img.addEventListener('load', () => rememberSize(img));
    }
  }
}
