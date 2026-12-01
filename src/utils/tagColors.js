export const TAG_SWATCHES = [
  { color: '#DBEAFE', name: 'Blue' },
  { color: '#DCFCE7', name: 'Green' },
  { color: '#FEF3C7', name: 'Yellow' },
  { color: '#F3E8FF', name: 'Purple' },
  { color: '#FEE2E2', name: 'Red' },
  { color: '#E0E7FF', name: 'Indigo' },
  { color: '#CCFBF1', name: 'Teal' },
]

export const DEFAULT_TAG_COLOR = TAG_SWATCHES[0].color

export function isPresetColor(color) {
  return TAG_SWATCHES.some(swatch => swatch.color.toLowerCase() === String(color).toLowerCase())
}
