/** Files carried by a paste, drop or file picker data transfer. */
export function filesFromTransfer(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  const list = data.files;
  if (list && list.length > 0) {
    for (let index = 0; index < list.length; index += 1) {
      const file = typeof list.item === "function" ? list.item(index) : (list as unknown as File[])[index];
      if (file) files.push(file);
    }
  }
  if (files.length === 0 && data.items && data.items.length > 0) {
    for (let index = 0; index < data.items.length; index += 1) {
      const item = data.items[index];
      if (item && item.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  return files;
}

/** Whether a drag carries files (Finder, Explorer or a browser file drag). */
export function hasFileTransfer(data: DataTransfer | null): boolean {
  if (!data) return false;
  const types = Array.from(data.types ?? []);
  if (types.includes("Files")) return true;
  if ((data.files?.length ?? 0) > 0) return true;
  return Array.from(data.items ?? []).some((item) => item.kind === "file");
}
