/**
 * Fits a markdown memory file into a prompt budget. Entries are appended at the end of their
 * section, so each section keeps its heading and its newest lines; older lines stay on disk.
 */
export function trimMemoryForPrompt(text: string, limit: number): string {
  const clean = text.trim();
  if (clean.length <= limit) return clean;

  const lines = clean.split(/\r?\n/);
  const keep = new Set<number>();
  let used = 0;
  const take = (idx: number) => {
    keep.add(idx);
    used += lines[idx].length + 1;
  };

  // Section bodies in file order; the title and headings are always kept.
  const sections: number[][] = [];
  let current: number[] = [];
  lines.forEach((line, idx) => {
    if (/^#{1,6}\s/.test(line)) {
      if (current.length) sections.push(current);
      current = [];
      take(idx);
    } else if (line.trim()) {
      current.push(idx);
    }
  });
  if (current.length) sections.push(current);

  // Round-robin from the newest line of every section so no section is starved.
  const cursors = sections.map((body) => body.length - 1);
  let progressed = true;
  while (progressed) {
    progressed = false;
    sections.forEach((body, s) => {
      const idx = body[cursors[s]];
      if (idx === undefined) return;
      if (used + lines[idx].length + 1 > limit) {
        cursors[s] = -1;
        return;
      }
      take(idx);
      cursors[s] -= 1;
      progressed = true;
    });
  }

  const out: string[] = [];
  let skipped = 0;
  lines.forEach((line, idx) => {
    if (keep.has(idx)) {
      if (skipped) out.push(`- …(较早 ${skipped} 条见磁盘文件)`);
      skipped = 0;
      out.push(line);
    } else if (line.trim()) {
      skipped += 1;
    }
  });
  if (skipped) out.push(`- …(较早 ${skipped} 条见磁盘文件)`);
  return out.join('\n');
}
