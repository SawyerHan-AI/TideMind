import crypto from 'node:crypto';

/** Pure shared input contract: no config, database or provider/model calls. */
export const EMBEDDING_INPUT_VERSION = 'title-content-v1';
export const EMBEDDING_SEGMENT_VERSION = 'boundary-500-400-overlap50-v1';

const SEGMENT_THRESHOLD = 500;
const SEGMENT_TARGET = 400;
const SEGMENT_OVERLAP = 50;

function splitsSurrogate(text: string, index: number): boolean {
  return (text.charCodeAt(index - 1) & 0xfc00) === 0xd800
    && (text.charCodeAt(index) & 0xfc00) === 0xdc00;
}

/**
 * 对未修复版本也使用有界查找。旧 lastIndexOf 从 end 一路向前扫到全文开头，
 * 实际只接受 (start,end] 内的边界。多读一字符是为了识别恰好始于 end 的双字符分隔符。
 */
function segmentWindow(text: string, start: number) {
  const end = start + SEGMENT_THRESHOLD;
  const window = text.slice(start + 1, end + 2);
  let offset = -1;
  for (const separator of ['\n\n', '\n', '。', '. ']) {
    offset = window.lastIndexOf(separator, SEGMENT_THRESHOLD - 1);
    if (offset >= 0) break;
  }
  const cut = offset < 0 ? end : start + offset + 2;
  const next = Math.max(cut - SEGMENT_OVERLAP, start + SEGMENT_TARGET);
  // 短标题后的换行曾使第一段只剩标题，而下一段从第 400 字符开始。
  const gap = cut < next && text.slice(cut, next).trim().length > 0;
  return { cut, next, repair: gap || splitsSurrogate(text, cut) || splitsSurrogate(text, next) };
}

function needsRepair(text: string): boolean {
  for (let start = 0; start + SEGMENT_THRESHOLD < text.length;) {
    const window = segmentWindow(text, start);
    if (window.repair) return true;
    start = window.next;
  }
  return false;
}

/** Legacy mode is only for validating uploads and downloads from older clients. */
export function segmentForEmbedding(content: string, legacy = false): string[] {
  if (!content.trim()) return [];
  if (content.length < SEGMENT_THRESHOLD) return [content];
  const segments: string[] = [];
  let start = 0;
  while (start + SEGMENT_THRESHOLD < content.length) {
    const window = segmentWindow(content, start);
    let { cut, next } = window;
    if (window.repair && !legacy) {
      cut = start + SEGMENT_THRESHOLD;
      if (splitsSurrogate(content, cut)) cut--;
      next = cut - SEGMENT_OVERLAP;
      if (splitsSurrogate(content, next)) next--;
    }
    const part = content.slice(start, cut).trim();
    if (part) segments.push(part);
    start = next;
  }
  const last = content.slice(start).trim();
  if (last) segments.push(last);
  return segments;
}

export function nodeEmbeddingInput(content: string, title?: string | null): string {
  return content.trim() ? (title ? `${title}\n\n${content}` : content) : (title ?? '');
}

/**
 * Keep the model profile and all unaffected cache keys stable. Only an input
 * whose old boundaries lost text gets a distinct key. FF cannot be the first
 * byte of the original UTF-8 input. The source text itself is never modified.
 */
export function nodeEmbeddingInputHash(content: string, title?: string | null, legacy = false): string {
  const input = nodeEmbeddingInput(content, title);
  if (!legacy && needsRepair(input)) {
    return crypto.createHash('sha256').update(Buffer.from([0xff])).update('segment-coverage-v2\0').update(input).digest('hex');
  }
  return crypto.hash ? crypto.hash('sha256', input) : crypto.createHash('sha256').update(input).digest('hex');
}
