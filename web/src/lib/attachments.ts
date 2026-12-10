export const MAX_ATTACHMENTS = 8;

export function isInlineImage(file: File): boolean {
  return /^image\/(png|jpeg|gif|webp)$/.test(file.type) && file.size > 0 && file.size <= 5 * 1024 * 1024;
}

/** The existing images payload stays separate from documents and other files. */
export async function encodeAttachments(attachments: File[]) {
  const images: { mediaType: string; data: string }[] = [];
  const files: { name: string; data: string }[] = [];
  const preview = { images: [] as string[], files: [] as { name: string }[] };
  for (const file of attachments) {
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reader.onabort = () => reject(new Error(`Не удалось прочитать «${file.name}»`));
      reader.readAsDataURL(file);
    });
    const data = url.slice(url.indexOf(',') + 1);
    if (isInlineImage(file)) {
      images.push({ mediaType: file.type, data });
      preview.images.push(url);
    } else {
      files.push({ name: file.name, data });
      preview.files.push({ name: file.name });
    }
  }
  return { images: images.length ? images : undefined, files: files.length ? files : undefined, preview };
}
