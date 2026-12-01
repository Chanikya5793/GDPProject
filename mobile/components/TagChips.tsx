import { Text, View } from 'react-native';
import { PlannerRecordId, Tag } from '@/types';
import { tagBackground, tagsForRecord, tagTextColor } from '@/utils/tagColors';

/** A record's tags as small colored chips. Renders nothing when untagged. */
export default function TagChips({ tagIds, catalog, max = 3 }: {
  tagIds: PlannerRecordId[] | undefined;
  catalog: Tag[];
  max?: number;
}) {
  const tags = tagsForRecord(catalog, tagIds);
  if (!tags.length) return null;
  const shown = tags.slice(0, max);
  const hidden = tags.length - shown.length;
  return (
    <View accessible accessibilityLabel={`Tags: ${tags.map(tag => tag.name).join(', ')}`}
      style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
      {shown.map(tag => (
        <View key={String(tag.id)} style={{
          backgroundColor: tagBackground(tag.color), borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2,
        }}>
          <Text style={{ color: tagTextColor(tag.color), fontSize: 11, fontWeight: '600' }} numberOfLines={1}>
            #{tag.name}
          </Text>
        </View>
      ))}
      {hidden > 0 && (
        <View style={{ backgroundColor: '#E5E7EB', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 }}>
          <Text style={{ color: '#1F2937', fontSize: 11, fontWeight: '600' }}>+{hidden}</Text>
        </View>
      )}
    </View>
  );
}
