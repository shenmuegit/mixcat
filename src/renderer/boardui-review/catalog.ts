export type ReviewDisposition = '接入' | '条件' | '参考' | '维持';
export type ReviewEntry = {
  id: number;
  slug: string;
  title: string;
  disposition: ReviewDisposition;
  section: string;
  technical: boolean;
};

export function parseReviewCatalog(spec: string): ReviewEntry[] {
  const entries: ReviewEntry[] = [];
  const numbers = new Set<number>();
  const lines = spec.split(/\r?\n/);
  let section = '可视基础';
  let technical = false;
  for (const [index, line] of lines.entries()) {
    const group = /^### (.+)$/.exec(line);
    if (group) section = group[1];
    if (line.startsWith('## 技术与兼容条目')) {
      section = '技术与兼容';
      technical = true;
    }
    const heading = /^#### (\d{3}) ([a-z0-9-]+)\s*$/.exec(line);
    if (!heading) continue;
    const id = Number(heading[1]);
    const description = /^\*\*(.+?)\*\*\s*·\s*(接入|条件|参考|维持)(?:\s|$)/.exec(lines[index + 2] ?? '');
    if (!description || numbers.has(id)) throw new Error(`无法登记设计编号 ${heading[1]}`);
    numbers.add(id);
    entries.push({ id, slug: heading[2], title: description[1], disposition: description[2] as ReviewDisposition, section, technical });
  }
  return entries;
}

export function reviewHref(entry: ReviewEntry): string {
  return `#/${String(entry.id).padStart(3, '0')}/${entry.slug}`;
}

export function reviewEntryAtHash(entries: readonly ReviewEntry[], hash: string): ReviewEntry | undefined {
  return entries.find(entry => reviewHref(entry) === hash);
}

export function searchReviewCatalog(entries: readonly ReviewEntry[], query: string): ReviewEntry[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter(entry => {
    const text = `${String(entry.id).padStart(3, '0')} ${entry.title} ${entry.slug}`.toLowerCase();
    return terms.every(term => text.includes(term));
  });
}
