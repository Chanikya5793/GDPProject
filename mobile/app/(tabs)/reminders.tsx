import TagPicker from '@/components/TagPicker';
import TagChips from '@/components/TagChips';
import { useTagCatalog } from '@/hooks/useTagCatalog';
import { refreshPlannerData } from '@/api/plannerClient';
import { useState, useEffect, useCallback } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, StyleSheet, TextInput,
  RefreshControl, Alert, Platform, Switch,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { usePlannerCacheUpdates } from '@/hooks/usePlannerCacheUpdates';
import { Ionicons } from '@expo/vector-icons';
import AskAiButton from '@/components/AskAiButton';
import SheetModal from '@/components/SheetModal';
import { EMPTY_DRAFT, fullDraftFromLink, LinkDraft, wantsNewRecord } from '@/utils/draftFromLink';
import { useAuth } from '@/contexts/AuthContext';
import { useAppTheme } from '@/theme/useAppTheme';
import { createStyles } from '@/theme/createStyles';
import { modalAnimation } from '@/theme/appearance';
import { getReminders, createReminder, updateReminder, deleteReminder, toggleReminder } from '@/api/reminders';
import { PlannerRecordId, Reminder } from '@/types';
import { parseTimeInput } from '@/utils/timeInput';
import { recurrenceLabel } from '@/utils/recurrence';
import SheetSaveButton, { SheetFormError } from '@/components/SheetSaveButton';
import { useSubmit } from '@/hooks/useSubmit';

function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatTime(t: string) {
  if (!t) return '';
  const [h, m] = t.split(':');
  const hour = parseInt(h);
  return `${hour % 12 || 12}:${m} ${hour >= 12 ? 'PM' : 'AM'}`;
}

function formatGroupDate(dateStr: string) {
  const todayStr = localDateStr();
  const d = new Date(dateStr + 'T00:00:00');
  const label = d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  return dateStr === todayStr ? `Today — ${label}` : label;
}

export default function RemindersScreen() {
  const { user } = useAuth();
  const { colors, accent, appearance } = useAppTheme();
  const [reminders, setReminders] = useState<Reminder[]>([]);
  usePlannerCacheUpdates('reminder', user?.id, setReminders);
  const { tags: tagCatalog, reload: reloadTags } = useTagCatalog(user?.id);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState<'upcoming' | 'past' | 'all'>('upcoming');
  const [modalVisible, setModalVisible] = useState(false);
  // Seeded by a `?new=` link — Siri, the Shortcuts app, or a tapped alert,
  // which may also carry a day, a time and notes. The parameters are cleared
  // once consumed, or navigating back here would reopen the form on a phrase
  // the student already dealt with.
  const [draft, setDraft] = useState<LinkDraft>(EMPTY_DRAFT);
  const params = useLocalSearchParams<{
    new?: string; due?: string; at?: string; notes?: string; focus?: string;
  }>();

  useEffect(() => {
    if (!wantsNewRecord(params.new)) return;
    setDraft(fullDraftFromLink(params));
    setEditingRem(null);
    setModalVisible(true);
    router.setParams({ new: undefined, due: undefined, at: undefined, notes: undefined });
  }, [params.new]);
  const [editingRem, setEditingRem] = useState<Reminder | null>(null);

  const loadData = useCallback(async () => {
    if (!user) return;
    const r = await getReminders(user.id);
    setReminders(r);
    setLoading(false);
  }, [user]);

  useEffect(() => { loadData(); }, [loadData]);

  useEffect(() => {
    if (!params.focus || loading) return;
    const item = reminders.find(reminder => String(reminder.id) === params.focus);
    if (item) {
      setEditingRem(item);
      setModalVisible(true);
    }
    router.setParams({ focus: undefined });
  }, [params.focus, reminders, loading]);

  const onRefresh = async () => { setRefreshing(true); try { await refreshPlannerData(true); await loadData(); } finally { setRefreshing(false); } };

  const handleSave = async (form: Partial<Reminder>) => {
    if (editingRem) {
      const updated = await updateReminder(editingRem.id, form);
      setReminders(prev => prev.map(r => r.id === editingRem.id ? updated : r));
    } else {
      const created = await createReminder({ ...form, userId: user!.id, title: form.title || '' });
      setReminders(prev => prev.some(item => item.id === created.id) ? prev : [...prev, created]);
    }
    setModalVisible(false);
    setEditingRem(null);
    void reloadTags();
  };

  const handleToggle = async (id: PlannerRecordId) => {
    const updated = await toggleReminder(id);
    setReminders(prev => prev.map(rem => (rem.id === id ? updated : rem)));
  };

  const handleDelete = (id: PlannerRecordId) => {
    Alert.alert('Delete Reminder', 'Are you sure?', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: async () => {
        await deleteReminder(id);
        setReminders(prev => prev.filter(r => r.id !== id));
      }},
    ]);
  };

  const todayStr = localDateStr();
  let filtered = [...reminders];
  if (filter === 'upcoming') filtered = filtered.filter(r => r.date >= todayStr);
  if (filter === 'past') filtered = filtered.filter(r => r.date < todayStr);
  filtered.sort((a, b) => a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || ''));

  // Group by date
  const groups: { date: string; items: Reminder[] }[] = [];
  let lastDate = '';
  for (const rem of filtered) {
    if (rem.date !== lastDate) {
      groups.push({ date: rem.date, items: [rem] });
      lastDate = rem.date;
    } else {
      groups[groups.length - 1].items.push(rem);
    }
  }

  const totalToday = reminders.filter(r => r.date === todayStr).length;
  const totalUpcoming = reminders.filter(r => r.date > todayStr).length;

  const s = makeStyles(colors, accent, appearance);

  return (
    <View style={s.container}>
      <View style={s.headerBar}>
        <Text style={s.subtitle}>
          {totalToday > 0 ? `${totalToday} today · ` : ''}{totalUpcoming} upcoming
        </Text>
        <TouchableOpacity
          style={[s.addBtn, { backgroundColor: accent.primary }]}
          onPress={() => { setEditingRem(null); setModalVisible(true); }}
        >
          <Ionicons name="add" size={20} color="#FFF" />
          <Text style={s.addBtnText}>Add</Text>
        </TouchableOpacity>
      </View>

      <View style={s.filterRow}>
        {(['upcoming', 'past', 'all'] as const).map(f => (
          <TouchableOpacity
            key={f}
            style={[s.filterPill, filter === f && { backgroundColor: accent.primary }]}
            onPress={() => setFilter(f)}
          >
            <Text style={[s.filterText, filter === f && { color: '#FFF' }]}>
              {f.charAt(0).toUpperCase() + f.slice(1)}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView
        contentContainerStyle={s.list}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={accent.primary} colors={[accent.primary]} progressBackgroundColor={colors.card} />}
      >
        {groups.length === 0 ? (
          <View style={s.empty}>
            <Ionicons name="notifications-outline" size={48} color={colors.textMuted} />
            <Text style={[s.emptyTitle, { color: colors.text }]}>No reminders</Text>
            <Text style={s.emptyText}>Add a reminder to get started.</Text>
          </View>
        ) : (
          groups.map(group => {
            const isOverdue = group.date < todayStr;
            const isToday = group.date === todayStr;
            return (
              <View key={group.date}>
                <Text style={[s.groupLabel, {
                  color: isOverdue ? colors.error : isToday ? accent.primary : colors.textSecondary,
                }]}>
                  {isOverdue ? '⚠ ' : ''}{formatGroupDate(group.date)}
                </Text>
                {group.items.map(rem => (
                  <View key={rem.id} style={[s.card, {
                    backgroundColor: colors.card,
                    borderColor: isOverdue ? colors.error : colors.border,
                    borderLeftWidth: isOverdue ? 3 : 1,
                    borderLeftColor: isOverdue ? colors.error : colors.border,
                  }]}>
                    <TouchableOpacity
                      style={[s.bellWrap, {
                        backgroundColor: rem.completed ? accent.primary : accent.surface,
                      }]}
                      onPress={() => handleToggle(rem.id)}
                      accessibilityRole="button"
                      accessibilityState={{ checked: Boolean(rem.completed) }}
                      accessibilityLabel={rem.completed
                        ? `Mark ${rem.title} as not done`
                        : `Mark ${rem.title} as done`}
                    >
                      <Ionicons
                        name={rem.completed ? 'checkmark' : 'notifications'}
                        size={18}
                        color={rem.completed ? '#FFF' : accent.primary}
                      />
                    </TouchableOpacity>
                    <View style={s.cardBody}>
                      <Text style={[s.cardTitle, {
                        color: rem.completed ? colors.textMuted : colors.text,
                        textDecorationLine: rem.completed ? 'line-through' : 'none',
                      }]}>{rem.title}</Text>
                      <Text style={[s.cardTime, { color: colors.textMuted }]}>
                        {formatTime(rem.time) || 'No time set'}
                        {recurrenceLabel(rem.recurrence) ? `  ↻ ${recurrenceLabel(rem.recurrence)}` : ''}
                      </Text>
                      {rem.notes ? <Text style={[s.cardNotes, { color: colors.textMuted }]} numberOfLines={2}>{rem.notes}</Text> : null}
                      <TagChips tagIds={rem.tagIds} catalog={tagCatalog} />
                    </View>
                    <View style={s.cardActions}>
                      <AskAiButton record={rem} kind="reminder" />
                      <TouchableOpacity onPress={() => { setEditingRem(rem); setModalVisible(true); }}>
                        <Ionicons name="pencil" size={18} color={colors.textMuted} />
                      </TouchableOpacity>
                      <TouchableOpacity onPress={() => handleDelete(rem.id)}>
                        <Ionicons name="trash-outline" size={18} color={colors.error} />
                      </TouchableOpacity>
                    </View>
                  </View>
                ))}
              </View>
            );
          })
        )}
        <View style={{ height: 100 }} />
      </ScrollView>

      <ReminderModal
        visible={modalVisible}
        draft={draft}
        reminder={editingRem}
        colors={colors}
        accent={accent}
          appearance={appearance}
        onSave={handleSave}
        onClose={() => { setModalVisible(false); setDraft(EMPTY_DRAFT); setEditingRem(null); }}
      />
    </View>
  );
}

function ReminderModal({
  visible, reminder, draft, colors, accent, appearance, onSave, onClose,
}: {
  visible: boolean;
  reminder: Reminder | null;
  /** What a link arrived with, used only when creating. */
  draft: LinkDraft;
  colors: ReturnType<typeof useAppTheme>['colors'];
  accent: ReturnType<typeof useAppTheme>['accent'];
  appearance: ReturnType<typeof useAppTheme>['appearance'];
  onSave: (form: Partial<Reminder>) => Promise<void>;
  onClose: () => void;
}) {
  const [title, setTitle] = useState('');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [approvedForAi, setApprovedForAi] = useState(true);
  const [tagIds, setTagIds] = useState<NonNullable<Reminder['tagIds']>>([]);
  const [notes, setNotes] = useState('');
  const [titleError, setTitleError] = useState(false);
  const { submit, busy, showBusy, error, setError } = useSubmit();

  useEffect(() => {
    if (visible) {
      setTitleError(false);
      setError('');
      setTitle(reminder?.title || draft.title);
      setDate(reminder?.date || draft.date || localDateStr());
      setTime(reminder?.time || draft.time);
      setApprovedForAi(reminder?._approvedForAi ?? true);
      setTagIds(reminder?.tagIds ?? []);
      setNotes(reminder?.notes || draft.notes);
    }
  }, [visible, reminder]);

  // Normalise on save so "9:30" becomes "09:30" rather than a 422 from the API.
  const parsedTime = parseTimeInput(time);

  const ms = createStyles(appearance)({
    container: { flex: 1, backgroundColor: colors.background },
    header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16, borderBottomWidth: 1, borderBottomColor: colors.border },
    headerTitle: { fontSize: 17, fontWeight: '600', color: colors.text },
    form: { padding: 20 },
    label: { fontSize: 14, fontWeight: '500', color: colors.textSecondary, marginBottom: 6, marginTop: 16 },
    input: { backgroundColor: colors.surfaceVariant, borderRadius: 10, padding: 14, fontSize: 16, color: colors.text, borderWidth: 1, borderColor: colors.border },
    fieldError: { fontSize: 12, marginTop: 6 },
  });

  return (
    <SheetModal visible={visible} animationType={modalAnimation(appearance.reducedMotion, 'slide')} onRequestClose={onClose}>
      <View style={ms.container}>
        <View style={ms.header}>
          <TouchableOpacity onPress={onClose}>
            <Text style={{ fontSize: 16, color: colors.textSecondary }}>Cancel</Text>
          </TouchableOpacity>
          <Text style={ms.headerTitle}>{reminder ? 'Edit Reminder' : 'New Reminder'}</Text>
          <SheetSaveButton
            label={reminder ? 'Save' : 'Add'}
            busy={busy}
            showBusy={showBusy}
            disabled={Boolean(parsedTime.error)}
            onPress={() => {
              if (parsedTime.error) return;
              if (!title.trim()) {
                setTitleError(true);
                return;
              }
              submit(() => onSave({ title: title.trim(), date, time: parsedTime.value ?? '', notes, tagIds, _approvedForAi: approvedForAi }));
            }}
          />
        </View>
        <SheetFormError message={error} />
        <ScrollView style={ms.form} keyboardShouldPersistTaps="handled">
          <Text style={ms.label}>Title</Text>
          <TextInput
            style={[ms.input, titleError ? { borderColor: colors.error } : null]}
            value={title}
            onChangeText={text => { setTitle(text); if (text.trim()) setTitleError(false); }}
            placeholder="What to remember?"
            placeholderTextColor={colors.textMuted}
            autoFocus
          />
          {titleError ? (
            <Text style={[ms.fieldError, { color: colors.error }]}>Add a title for the reminder</Text>
          ) : null}
          <Text style={ms.label}>Date</Text>
          <TextInput style={ms.input} value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" placeholderTextColor={colors.textMuted} />
          <Text style={ms.label}>Time</Text>
          <TextInput
            style={[ms.input, parsedTime.error ? { borderColor: colors.error } : null]}
            value={time}
            onChangeText={setTime}
            placeholder="HH:MM (24h), optional"
            placeholderTextColor={colors.textMuted}
            keyboardType="numbers-and-punctuation"
            accessibilityLabel="Reminder time, 24-hour HH:MM"
          />
          {parsedTime.error ? (
            <Text style={{ fontSize: 12, marginTop: 6, color: colors.error }}>{parsedTime.error}</Text>
          ) : null}
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 16 }}>
            <View style={{ flex: 1 }}>
              <Text style={ms.label}>Visible to the assistant</Text>
              <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2, lineHeight: 16 }}>
                Lets Bobby read this reminder when you ask about it.
              </Text>
            </View>
            <Switch
              value={approvedForAi}
              onValueChange={setApprovedForAi}
              trackColor={{ true: accent.primary, false: colors.surfaceVariant }}
              accessibilityLabel="Visible to the assistant"
            />
          </View>

          {visible && <TagPicker value={tagIds} onChange={setTagIds} />}
          <Text style={ms.label}>Notes</Text>
          <TextInput style={[ms.input, { height: 80, textAlignVertical: 'top' }]} value={notes} onChangeText={setNotes} placeholder="Details..." placeholderTextColor={colors.textMuted} multiline />
        </ScrollView>
      </View>
    </SheetModal>
  );
}

function makeStyles(colors: ReturnType<typeof useAppTheme>['colors'], accent: ReturnType<typeof useAppTheme>['accent'], appearance: ReturnType<typeof useAppTheme>['appearance']) {
  return createStyles(appearance)({
    container: { flex: 1, backgroundColor: colors.background },
    headerBar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 20, paddingVertical: 10 },
    subtitle: { fontSize: 13, color: colors.textSecondary },
    addBtn: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, gap: 4 },
    addBtnText: { color: '#FFF', fontWeight: '600', fontSize: 14 },
    filterRow: { flexDirection: 'row', paddingHorizontal: 20, gap: 8, marginBottom: 12 },
    filterPill: { paddingHorizontal: 16, paddingVertical: 7, borderRadius: 20, backgroundColor: colors.surfaceVariant },
    filterText: { fontSize: 13, fontWeight: '500', color: colors.text },
    list: { paddingHorizontal: 20 },
    groupLabel: { fontSize: 14, fontWeight: '600', marginTop: 16, marginBottom: 8 },
    card: { flexDirection: 'row', alignItems: 'flex-start', padding: 14, borderRadius: 12, borderWidth: 1, marginBottom: 8, gap: 12 },
    bellWrap: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
    cardBody: { flex: 1 },
    cardTitle: { fontSize: 15, fontWeight: '600', marginBottom: 2 },
    cardTime: { fontSize: 13 },
    cardNotes: { fontSize: 13, marginTop: 4 },
    // A row, not the column this was: a third control would otherwise stack
    // and stretch a card that already carries a title, a time and two lines of
    // notes. Matches the task card.
    cardActions: { flexDirection: 'row', alignItems: 'center', gap: 14 },
    empty: { alignItems: 'center', paddingTop: 60 },
    emptyTitle: { fontSize: 18, fontWeight: '600', marginTop: 12 },
    emptyText: { color: colors.textMuted, fontSize: 14, marginTop: 4 },
  });
}
