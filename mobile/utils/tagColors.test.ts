import { describe, expect, it } from 'vitest';
import { tagBackground, tagsForRecord, tagTextColor } from './tagColors';

const catalog = [
  { id: 'lab', name: 'Lab', color: '#DBEAFE' },
  { id: 'cs', name: 'CS', color: '#DCFCE7' },
  { id: 3, name: 'Old', color: '#FEF3C7' },
];

describe('tagsForRecord', () => {
  it('returns catalog tags in catalog order and skips unknown ids', () => {
    expect(tagsForRecord(catalog, ['cs', 'gone', 'lab']).map(t => t.id)).toEqual(['lab', 'cs']);
  });
  it('matches numeric and string ids alike', () => {
    expect(tagsForRecord(catalog, ['3']).map(t => t.name)).toEqual(['Old']);
  });
  it('is empty for an untagged record', () => {
    expect(tagsForRecord(catalog, undefined)).toEqual([]);
    expect(tagsForRecord(catalog, [])).toEqual([]);
  });
});

describe('tag colors', () => {
  it('normalizes hex colors and falls back for invalid ones', () => {
    expect(tagBackground('#abc')).toBe('#AABBCC');
    expect(tagBackground('#dbeafe')).toBe('#DBEAFE');
    expect(tagBackground('blue')).toBe('#E5E7EB');
    expect(tagBackground(undefined)).toBe('#E5E7EB');
  });
  it('uses dark text on pastel colors and white text on dark ones', () => {
    expect(tagTextColor('#DBEAFE')).toBe('#1F2937');
    expect(tagTextColor('#1E3A8A')).toBe('#FFFFFF');
  });
});
