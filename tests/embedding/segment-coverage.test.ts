import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  EMBEDDING_INPUT_VERSION, EMBEDDING_SEGMENT_VERSION,
  nodeEmbeddingInput, nodeEmbeddingInputHash, segmentForEmbedding,
} from '../../src/embedding/input-contract.js';
import { createVectorBundle, validateVectorBundle, type EmbeddingProfile } from '../../src/embedding/bundle-contract.js';

const profile: EmbeddingProfile = {
  version: 1, provider: 'fixture', model: 'fixture', revision: null, serviceIdentity: 'a'.repeat(64),
  dimensions: 3, requestOptions: {}, normalization: 'l2-f32-v1',
  inputVersion: EMBEDDING_INPUT_VERSION, segmentVersion: EMBEDDING_SEGMENT_VERSION,
};

describe('向量分段与已有缓存', () => {
  it.each(['\n\n', '\n', '。', '. '])('靠前的分隔符 %j 不会让后续正文消失', separator => {
    const input = 'title' + separator + 'important start ' + 'x'.repeat(1400);
    const segments = segmentForEmbedding(input);
    expect(segments.join('')).toContain('important start');
    expect(segmentForEmbedding(input, true).join('')).not.toContain('important start');
    expect(nodeEmbeddingInputHash(input)).not.toBe(nodeEmbeddingInputHash(input, null, true));
  });

  it.each([449, 499])('分段端点 %i 不拆开代理对', position => {
    const text = 'a'.repeat(position) + '🌊' + 'b'.repeat(510);
    const parts = segmentForEmbedding(text);
    expect(parts.some(s => s.includes('🌊'))).toBe(true);
    for (const part of parts) expect(Buffer.from(part).toString('utf8')).toBe(part);
  });

  it.each(['short', 'x'.repeat(500), '字'.repeat(999), 'x'.repeat(459) + '\n\n' + 'y'.repeat(400)])(
    '未受影响的输入保留原缓存键和分段', input => {
      expect(nodeEmbeddingInputHash(input)).toBe(createHash('sha256').update(input).digest('hex'));
      expect(segmentForEmbedding(input)).toEqual(segmentForEmbedding(input, true));
    },
  );

  it('旧缓存只允许服务端按原契约校验，不能被新客户端误用或换键后复用', () => {
    const node = { id: 'example', title: 'Header', content: 'important start ' + 'z'.repeat(1000) };
    const input = nodeEmbeddingInput(node.content, node.title);
    const vector = new Float32Array([1, 0, 0]);
    const fixed = createVectorBundle(node, profile, segmentForEmbedding(input).map(() => vector));
    expect(validateVectorBundle(fixed, node)).toEqual(fixed);
    const previous = { ...fixed, inputHash: nodeEmbeddingInputHash(node.content, node.title, true) };
    expect(() => validateVectorBundle(previous, node)).toThrow(/node input/);
    expect(() => validateVectorBundle(previous, node, { acceptLegacySegments: true })).toThrow(/segment/);
  });
});
