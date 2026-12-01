import { useCallback, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { getTags } from '@/api/tags';
import { Tag } from '@/types';

/**
 * The tag catalog, reloaded whenever the screen regains focus, so a tag
 * created, recolored or deleted in Settings shows on cards straight away.
 */
export function useTagCatalog(scope?: string | null): { tags: Tag[]; reload: () => Promise<void> } {
  const [tags, setTags] = useState<Tag[]>([]);
  const reload = useCallback(async () => {
    try {
      setTags(await getTags());
    } catch {
      // Keep the last catalog: an unreadable catalog only hides chips.
    }
  }, [scope]); // A new account reloads its own catalog.
  useFocusEffect(useCallback(() => { void reload(); }, [reload]));
  return { tags, reload };
}
