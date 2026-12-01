// Tag colors are pastel backgrounds. These helpers keep chip text readable on
// any tag color, including a custom one, in light and dark themes alike.

import { PlannerRecordId, Tag } from '@/types';

export const TAG_COLORS = ['#DBEAFE', '#DCFCE7', '#FEF3C7', '#F3E8FF', '#FEE2E2', '#E0E7FF', '#CCFBF1'] as const;
export const TAG_COLOR_NAMES = ['Blue', 'Green', 'Yellow', 'Purple', 'Red', 'Indigo', 'Teal'] as const;

const FALLBACK = '#E5E7EB';

/** A #RRGGBB color, or the neutral fallback for anything unparseable. */
export function tagBackground(color: string | undefined): string {
  if (!color) return FALLBACK;
  const value = color.trim();
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(value)) {
    return ('#' + value.slice(1).split('').map(c => c + c).join('')).toUpperCase();
  }
  return FALLBACK;
}

/** Dark text on light tag colors, white on dark ones (WCAG relative luminance). */
export function tagTextColor(color: string | undefined): string {
  const hex = tagBackground(color).slice(1);
  const channel = (offset: number) => {
    const v = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
  return luminance > 0.4 ? '#1F2937' : '#FFFFFF';
}

/** The catalog tags on a record, in catalog order; unknown ids are skipped. */
export function tagsForRecord(catalog: Tag[], tagIds: PlannerRecordId[] | undefined): Tag[] {
  if (!tagIds?.length) return [];
  const ids = new Set(tagIds.map(String));
  return catalog.filter(tag => ids.has(String(tag.id)));
}
