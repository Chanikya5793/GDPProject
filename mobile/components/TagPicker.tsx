import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { getTags } from '@/api/tags';
import { useAppTheme } from '@/theme/useAppTheme';
import { PlannerRecordId, Tag } from '@/types';
import { hasTag, toggleTagId } from '@/utils/noteTags';
import { tagBackground, tagTextColor } from '@/utils/tagColors';

export default function TagPicker({ value, onChange }: {
  value: PlannerRecordId[];
  onChange: (ids: PlannerRecordId[]) => void;
}) {
  const { colors, accent } = useAppTheme();
  const [tags, setTags] = useState<Tag[] | null>(null);
  useEffect(() => {
    let active = true;
    getTags().then(result => { if (active) setTags(result); }).catch(() => { if (active) setTags([]); });
    return () => { active = false; };
  }, []);
  if (tags === null) return null;

  return (
    <View style={{ gap: 6, marginTop: 16 }}>
      <Text style={{ color: colors.textSecondary }}>Tags</Text>
      {tags.length === 0 ? (
        <Pressable accessibilityRole="link" onPress={() => router.push('/settings')} style={{ paddingVertical: 8 }}>
          <Text style={{ color: colors.textMuted }}>
            No tags yet. <Text style={{ color: accent.primary, fontWeight: '600' }}>Create them in Settings.</Text>
          </Text>
        </Pressable>
      ) : (
        <>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {tags.map(tag => {
              const selected = hasTag({ tagIds: value }, tag.id);
              const ink = tagTextColor(tag.color);
              return (
                <Pressable key={tag.id} accessibilityRole="checkbox" accessibilityState={{ checked: selected }}
                  accessibilityLabel={selected ? `${tag.name}, tagged` : tag.name}
                  accessibilityHint={selected ? 'Removes this tag from this item' : 'Adds this tag to this item'}
                  onPress={() => onChange(toggleTagId(value, tag.id))}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 4,
                    paddingVertical: 10, paddingHorizontal: 12, borderRadius: 8,
                    borderWidth: selected ? 2 : 1,
                    borderColor: selected ? accent.primary : colors.border,
                    backgroundColor: selected ? tagBackground(tag.color) : colors.surfaceVariant }}>
                  <Ionicons name={selected ? 'checkmark-circle' : 'ellipse-outline'} size={16}
                    color={selected ? ink : colors.textMuted} />
                  <Text style={{ color: selected ? ink : colors.text, fontWeight: selected ? '600' : '400' }}>
                    {tag.name}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={{ color: colors.textMuted, fontSize: 12 }}>Tap a tag again to remove it from this item.</Text>
        </>
      )}
    </View>
  );
}
