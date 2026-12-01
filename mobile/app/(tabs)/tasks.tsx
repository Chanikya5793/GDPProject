import TagPicker from '@/components/TagPicker';
import TagChips from '@/components/TagChips';
import { useTagCatalog } from '@/hooks/useTagCatalog';
import { refreshPlannerData } from '@/api/plannerClient';
import { useState, useEffect, useCallback, useRef } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, StyleSheet, TextInput,
  RefreshControl, Alert, LayoutAnimation, Switch,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { usePlannerCacheUpdates } from '@/hooks/usePlannerCacheUpdates';
import { Ionicons } from '@expo/vector-icons';
import AskAiButton from '@/components/AskAiButton';
import SheetModal from '@/components/SheetModal';
import { EMPTY_DRAFT, fullDraftFromLink, LinkDraft, wantsNewRecord } from '@/utils/draftFromLink';
import { useAuth } from '@/contexts/AuthContext';
import { useSettings } from '@/contexts/SettingsContext';
import { useAppTheme } from '@/theme/useAppTheme';
import { createStyles } from '@/theme/createStyles';
import { modalAnimation } from '@/theme/appearance';
import { getTasks, createTask, updateTask, deleteTask, toggleTask, batchUpdateTasks } from '@/api/tasks';
import {
  DEFAULT_DAILY_TASK_LIMIT,
  OverloadedDay as ScheduleOverloadedDay,
  RescheduleSuggestion as ScheduleSuggestion,
  detectOverloadedDays,
  suggestReschedule,
} from '@/utils/schedule';
import { getCategories } from '@/api/categories';
import { Category, PlannerRecordId, Task } from '@/types';
import { parseTimeInput } from '@/utils/timeInput';
import { recurrenceLabel } from '@/utils/recurrence';
import { compareByDue, groupTasksByDate } from '@/utils/taskGroups';
import { escalationBadgeLabel } from '@/utils/escalationBadge';
import SheetSaveButton, { SheetFormError } from '@/components/SheetSaveButton';
import { useSubmit } from '@/hooks/useSubmit';

// ─── priority escalation (inlined so Metro always picks up changes) ──────────

type EscalatedPriority = {
  effective: Task['priority'];
  original: Task['priority'];
  wasEscalated: boolean;
  daysUntilDue: number;
};

type OverloadedDay = ScheduleOverloadedDay<Task>;
type RescheduleSuggestion = ScheduleSuggestion<Task>;

function getDaysUntilDue(dueDateStr: string): number {
  if (!dueDateStr) return Infinity;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(dueDateStr + 'T00:00:00');
  return Math.floor((due.getTime() - today.getTime()) / 86400000);
}

/** Computes effective display priority based on deadline proximity. */
function getEffectivePriority(task: Task): EscalatedPriority {
  const daysUntilDue = getDaysUntilDue(task.dueDate);
  const original = task.priority;
  let effective: Task['priority'] = original;
  // Pinned by the student. Escalating the badge anyway would read as the app
  // ignoring the toggle they just set, even though nothing actually moved.
  if (!task.completed && task.dueDate && !task.keepScheduled) {
    if (daysUntilDue <= 1) {
      effective = 'high';                          // overdue / today / tomorrow → HIGH
    } else if (daysUntilDue <= 3) {
      if (original === 'low') effective = 'medium'; // 2-3 days: LOW → MEDIUM
    } else if (daysUntilDue <= 4) {
      if (original === 'low') effective = 'medium'; // 4 days: mild escalation
    }
  }
  return { effective, original, wasEscalated: effective !== original, daysUntilDue };
}

/** Friendly date label relative to today. */
function friendlyDate(dateStr: string): string {
  const days = getDaysUntilDue(dateStr);
  if (days < 0) return 'Overdue';
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

// ─── helpers ────────────────────────────────────────────────────────────────

function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatDate(dateStr: string) {
  if (!dateStr) return '';
  const todayStr = localDateStr();
  if (dateStr === todayStr) return 'Today';
  // A date in another year needs it, or last October's overdue work reads as this week's.
  const year = dateStr.slice(0, 4) === todayStr.slice(0, 4) ? undefined : 'numeric';
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year });
}

/** Section heading for a day: Today / Tomorrow, otherwise the date. */
function sectionLabel(dateStr: string) {
  if (!dateStr) return 'No due date';
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (dateStr === localDateStr(tomorrow)) return 'Tomorrow';
  return formatDate(dateStr);
}

function formatTime(t: string) {
  if (!t) return '';
  const [h, m] = t.split(':');
  const hour = parseInt(h);
  return `${hour % 12 || 12}:${m} ${hour >= 12 ? 'PM' : 'AM'}`;
}

// ─── main screen ────────────────────────────────────────────────────────────

export default function TasksScreen() {
  const { user } = useAuth();
  const { settings } = useSettings();
  const { colors, accent, appearance } = useAppTheme();

  const [tasks, setTasks] = useState<Task[]>([]);
  usePlannerCacheUpdates('task', user?.id, setTasks);
  const [categories, setCategories] = useState<Category[]>([]);
  const { tags: tagCatalog, reload: reloadTags } = useTagCatalog(user?.id);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState<'active' | 'completed' | 'all'>('active');
  const [modalVisible, setModalVisible] = useState(false);
  // Seeded by a `?new=` link — Siri, the Shortcuts app, or a tapped alert,
  // which may also carry a due date, priority, category and notes. The
  // parameters are cleared once consumed, or navigating back here would reopen
  // the form on a phrase the student already dealt with.
  const [draft, setDraft] = useState<LinkDraft>(EMPTY_DRAFT);
  const params = useLocalSearchParams<{
    new?: string; due?: string; at?: string;
    priority?: string; category?: string; notes?: string; focus?: string;
  }>();

  useEffect(() => {
    if (!wantsNewRecord(params.new)) return;
    setDraft(fullDraftFromLink(params));
    setEditingTask(null);
    setModalVisible(true);
    router.setParams({
      new: undefined, due: undefined, at: undefined,
      priority: undefined, category: undefined, notes: undefined,
    });
  }, [params.new]);
  const [editingTask, setEditingTask] = useState<Task | null>(null);
  const [rescheduleVisible, setRescheduleVisible] = useState(false);
  const [autoBalanced, setAutoBalanced] = useState<RescheduleSuggestion[] | null>(null);
  // Tasks auto-balance has already relocated this session. Re-proposing them is
  // what would make the automatic pass shuffle the same task back and forth.
  const autoMovedIds = useRef<Set<PlannerRecordId>>(new Set());
  const dailyLimit = Number(settings.dailyTaskLimit) || DEFAULT_DAILY_TASK_LIMIT;

  const loadData = useCallback(async () => {
    if (!user) return;
    const [t, c] = await Promise.all([getTasks(user.id), getCategories(user.id)]);
    setTasks(t);
    setCategories(c);
    setLoading(false);
  }, [user]);

  useEffect(() => { loadData(); }, [loadData]);

  useEffect(() => {
    if (!params.focus || loading) return;
    const item = tasks.find(task => String(task.id) === params.focus);
    if (item) {
      setEditingTask(item);
      setModalVisible(true);
    }
    router.setParams({ focus: undefined });
  }, [params.focus, tasks, loading]);

  const onRefresh = async () => { setRefreshing(true); try { await refreshPlannerData(true); await loadData(); } finally { setRefreshing(false); } };

  const handleToggle = async (id: PlannerRecordId) => {
    const updated = await toggleTask(id);
    setTasks(prev => prev.map(t => t.id === id ? updated : t));
  };

  const handleDelete = (id: PlannerRecordId) => {
    Alert.alert('Delete Task', 'Are you sure?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete', style: 'destructive', onPress: async () => {
          await deleteTask(id);
          setTasks(prev => prev.filter(t => t.id !== id));
        },
      },
    ]);
  };

  const handleSave = async (form: Partial<Task>) => {
    if (editingTask) {
      const updated = await updateTask(editingTask.id, form);
      setTasks(prev => prev.map(t => t.id === editingTask.id ? updated : t));
    } else {
      const created = await createTask({ ...form, userId: user!.id, title: form.title || '' });
      setTasks(prev => prev.some(item => item.id === created.id) ? prev : [...prev, created]);
    }
    setModalVisible(false);
    setEditingTask(null);
    void reloadTags();
  };

  const applyMoves = useCallback(async (moves: RescheduleSuggestion[]) => {
    if (moves.length === 0) return;
    await batchUpdateTasks(moves.map(m => ({ id: m.task.id, changes: { dueDate: m.to } })));
    if (!appearance.reducedMotion) LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    setTasks(prev =>
      prev.map(t => {
        const hit = moves.find(m => m.task.id === t.id);
        return hit ? { ...t, dueDate: hit.to } : t;
      }),
    );
  }, []);

  const handleApplyReschedule = async (accepted: RescheduleSuggestion[]) => {
    await applyMoves(accepted);
    setRescheduleVisible(false);
  };

  const handleUndoAutoBalance = async () => {
    const moves = autoBalanced || [];
    // Restore the original dates, but leave the ids marked as already moved so
    // the automatic pass does not immediately undo the undo.
    await applyMoves(moves.map(m => ({ task: m.task, from: m.to, to: m.from })));
    setAutoBalanced(null);
  };

  // Auto-balance: pull overflow off crowded future days without waiting for the
  // user to open the optimize sheet. Ids are banked before the write so a
  // re-render mid-flight cannot queue the same move twice; that plus the finite
  // task count is what makes this settle instead of looping.
  useEffect(() => {
    if (loading || !settings.autoBalance) return;
    const days = detectOverloadedDays(tasks, dailyLimit);
    if (days.length === 0) return;
    const moves = suggestReschedule(days, tasks, dailyLimit, undefined, autoMovedIds.current);
    if (moves.length === 0) return;

    let cancelled = false;
    moves.forEach(m => autoMovedIds.current.add(m.task.id));
    applyMoves(moves).then(() => {
      if (!cancelled) setAutoBalanced(prev => [...(prev || []), ...moves]);
    });
    return () => { cancelled = true; };
  }, [tasks, loading, settings.autoBalance, dailyLimit, applyMoves]);

  const todayStr = localDateStr();
  let filtered = [...tasks];
  if (filter === 'active') filtered = filtered.filter(t => !t.completed);
  else if (filter === 'completed') filtered = filtered.filter(t => t.completed);
  filtered.sort(compareByDue);
  const dateGroups = groupTasksByDate(filtered, todayStr);

  const activeCount = tasks.filter(t => !t.completed).length;
  const completedCount = tasks.filter(t => t.completed).length;
  const overdueCount = tasks.filter(t => !t.completed && t.dueDate && t.dueDate < todayStr).length;

  // Overload detection – only show banner when viewing active tasks
  const overloadedDays = filter !== 'completed' ? detectOverloadedDays(tasks, dailyLimit) : [];
  const rescheduleSuggestions = overloadedDays.length > 0
    ? suggestReschedule(overloadedDays, tasks, dailyLimit)
    : [];

  const s = makeStyles(colors, accent, appearance);

  // Priority color palette
  const priorityColors = {
    high: { bg: colors.priorityHigh, text: colors.priorityHighText },
    medium: { bg: colors.priorityMedium, text: colors.priorityMediumText },
    low: { bg: colors.priorityLow, text: colors.priorityLowText },
  };

  return (
    <View style={s.container}>
      {/* Header bar */}
      <View style={s.headerBar}>
        <Text style={s.subtitle}>
          {activeCount} active · {completedCount} done
          {overdueCount > 0 ? ` · ${overdueCount} overdue` : ''}
        </Text>
        <TouchableOpacity
          style={[s.addBtn, { backgroundColor: accent.primary }]}
          onPress={() => { setEditingTask(null); setModalVisible(true); }}
        >
          <Ionicons name="add" size={20} color="#FFF" />
          <Text style={s.addBtnText}>Add Task</Text>
        </TouchableOpacity>
      </View>

      {/* Filter pills */}
      <View style={s.filterRow}>
        {(['active', 'completed', 'all'] as const).map(f => (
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

      {/* Overload warning banner */}
      {autoBalanced && autoBalanced.length > 0 && (
        <View style={[s.overloadBanner, { backgroundColor: '#ECFDF5', borderColor: '#10B981' }]}>
          <Ionicons name="checkmark-circle-outline" size={18} color="#047857" />
          <View style={{ flex: 1, marginLeft: 8 }}>
            <Text style={[s.overloadTitle, { color: '#065F46' }]}>
              Auto-balanced {autoBalanced.length} task{autoBalanced.length !== 1 ? 's' : ''}
            </Text>
            <Text style={[s.overloadSub, { color: '#047857' }]}>
              Pulled to earlier free days to stay under {dailyLimit} task
              {dailyLimit !== 1 ? 's' : ''} a day.
            </Text>
          </View>
          <TouchableOpacity
            onPress={handleUndoAutoBalance}
            accessibilityRole="button"
            accessibilityLabel="Undo auto-balance"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <Text style={[s.overloadTitle, { color: '#047857' }]}>Undo</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => setAutoBalanced(null)}
            accessibilityRole="button"
            accessibilityLabel="Dismiss auto-balance notice"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            style={{ marginLeft: 12 }}
          >
            <Ionicons name="close" size={16} color="#047857" />
          </TouchableOpacity>
        </View>
      )}

      {overloadedDays.length > 0 && (
        <TouchableOpacity
          style={[s.overloadBanner, { backgroundColor: '#FFF3CD', borderColor: '#FBBF24' }]}
          onPress={() => setRescheduleVisible(true)}
          activeOpacity={0.8}
        >
          <Ionicons name="warning-outline" size={18} color="#B45309" />
          <View style={{ flex: 1, marginLeft: 8 }}>
            <Text style={[s.overloadTitle, { color: '#92400E' }]}>
              {overloadedDays.length === 1
                ? `${overloadedDays[0].tasks.length} tasks on ${friendlyDate(overloadedDays[0].date)}`
                : `${overloadedDays.length} overloaded days detected`}
            </Text>
            <Text style={[s.overloadSub, { color: '#B45309' }]}>
              Pull tasks to earlier free days · {rescheduleSuggestions.length} suggestions
            </Text>
          </View>
          <Ionicons name="chevron-forward" size={16} color="#B45309" />
        </TouchableOpacity>
      )}

      <ScrollView
        contentContainerStyle={s.list}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={accent.primary} colors={[accent.primary]} progressBackgroundColor={colors.card} />}
      >
        {loading ? (
          <Text style={s.emptyText}>Loading tasks…</Text>
        ) : filtered.length === 0 ? (
          <View style={s.empty}>
            <Ionicons name="checkbox-outline" size={48} color={colors.textMuted} />
            <Text style={[s.emptyTitle, { color: colors.text }]}>No tasks found</Text>
            <Text style={s.emptyText}>Adjust filters or add a new task.</Text>
          </View>
        ) : (
          dateGroups.map(group => (
          <View key={group.date || 'no-due-date'} style={s.dateGroup}>
            <View
              style={s.dateGroupHeader}
              accessibilityRole="header"
              accessibilityLabel={`${sectionLabel(group.date)}${group.overdue ? ', overdue' : ''}`}
            >
              {group.overdue ? <Ionicons name="warning" size={14} color={colors.error} /> : null}
              <Text style={[s.dateGroupLabel, {
                color: group.overdue ? colors.error : group.isToday ? accent.primary : colors.textSecondary,
              }]}>
                {sectionLabel(group.date)}
              </Text>
            </View>
          {group.tasks.map(task => {
            const ep = getEffectivePriority(task);
            const isOverdue = !task.completed && task.dueDate && task.dueDate < todayStr;
            const pc = task.completed
              ? { bg: colors.surfaceVariant, text: colors.textMuted }
              : priorityColors[ep.effective] ?? priorityColors.medium;

            return (
              <TouchableOpacity
                key={task.id}
                style={[s.card, {
                  backgroundColor: pc.bg,
                  borderColor: isOverdue ? colors.error : colors.border,
                  borderLeftWidth: isOverdue ? 4 : 1,
                  borderLeftColor: isOverdue ? colors.error : colors.border,
                }]}
                onPress={() => handleToggle(task.id)}
                onLongPress={() => { setEditingTask(task); setModalVisible(true); }}
                activeOpacity={0.75}
              >
                <View style={s.cardTop}>
                  {/* Checkbox */}
                  <View style={[s.check, {
                    borderColor: task.completed ? accent.primary : pc.text,
                    backgroundColor: task.completed ? accent.primary : 'transparent',
                  }]}>
                    {task.completed && <Ionicons name="checkmark" size={12} color="#FFF" />}
                  </View>

                  {/* Body */}
                  <View style={s.cardBody}>
                    <View style={s.titleRow}>
                      <Text style={[s.cardTitle, {
                        color: pc.text,
                        textDecorationLine: task.completed ? 'line-through' : 'none',
                        flex: 1,
                      }]} numberOfLines={2}>
                        {task.title}
                      </Text>
                      {/* Priority badge row */}
                      <View style={s.badgeRow}>
                        {ep.wasEscalated && !task.completed && (
                          <View style={[s.escalateBadge, { backgroundColor: '#DC2626' }]}>
                            <Ionicons name="arrow-up" size={9} color="#FFF" />
                            <Text style={s.escalateBadgeText}>
                              {escalationBadgeLabel(ep.daysUntilDue)}
                            </Text>
                          </View>
                        )}
                        <View style={[s.priorityBadge, {
                          backgroundColor: task.completed
                            ? colors.surfaceVariant
                            : priorityColors[ep.effective]?.bg ?? pc.bg,
                          borderColor: task.completed ? colors.border : pc.text + '44',
                        }]}>
                          <Text style={[s.priorityBadgeText, { color: pc.text }]}>
                            {ep.effective.charAt(0).toUpperCase() + ep.effective.slice(1)}
                            {ep.wasEscalated && !task.completed ? ` ↑` : ''}
                          </Text>
                        </View>
                      </View>
                    </View>

                    <View style={s.cardMeta}>
                      {task.dueDate && (
                        <Text style={[s.cardMetaText, {
                          color: isOverdue ? colors.error : pc.text,
                          fontWeight: isOverdue ? '600' : '400',
                        }]}>
                          {isOverdue ? '⚠ ' : ''}{formatDate(task.dueDate)}
                          {task.dueTime ? ` · ${formatTime(task.dueTime)}` : ''}
                        </Text>
                      )}
                      {task.category && (
                        <Text style={[s.cardMetaText, { color: task.completed ? colors.textMuted : pc.text }]}>
                          {task.category}
                        </Text>
                      )}
                      {recurrenceLabel(task.recurrence) && (
                        <Text style={[s.cardMetaText, { color: accent.primary }]}>
                          ↻ {recurrenceLabel(task.recurrence)}
                        </Text>
                      )}
                    </View>
                    <TagChips tagIds={task.tagIds} catalog={tagCatalog} />
                  </View>

                  {/* Actions */}
                  <View style={s.cardActions}>
                    <AskAiButton record={task} kind="task" />
                    <TouchableOpacity onPress={() => { setEditingTask(task); setModalVisible(true); }}>
                      <Ionicons name="pencil" size={18} color={colors.textMuted} />
                    </TouchableOpacity>
                    <TouchableOpacity onPress={() => handleDelete(task.id)}>
                      <Ionicons name="trash-outline" size={18} color={colors.error} />
                    </TouchableOpacity>
                  </View>
                </View>

                {task.notes ? (
                  <Text style={[s.cardNotes, { color: task.completed ? colors.textMuted : pc.text }]} numberOfLines={2}>
                    {task.notes}
                  </Text>
                ) : null}
              </TouchableOpacity>
            );
          })}
          </View>
          ))
        )}
        <View style={{ height: 100 }} />
      </ScrollView>

      {/* Task create/edit modal */}
      <TaskModal
        visible={modalVisible}
        draft={draft}
        task={editingTask}
        categories={categories}
        colors={colors}
        accent={accent}
          appearance={appearance}
        defaultPriority={settings.defaultPriority}
        defaultCategory={settings.defaultCategory}
        onSave={handleSave}
        onClose={() => { setModalVisible(false); setDraft(EMPTY_DRAFT); setEditingTask(null); }}
      />

      {/* Reschedule modal */}
      <RescheduleModal
        visible={rescheduleVisible}
        overloadedDays={overloadedDays}
        suggestions={rescheduleSuggestions}
        colors={colors}
        accent={accent}
          appearance={appearance}
        onApply={handleApplyReschedule}
        onClose={() => setRescheduleVisible(false)}
      />
    </View>
  );
}

// ─── Reschedule Modal ────────────────────────────────────────────────────────

function RescheduleModal({
  visible, overloadedDays, suggestions, colors, accent, appearance, onApply, onClose,
}: {
  visible: boolean;
  overloadedDays: OverloadedDay[];
  suggestions: RescheduleSuggestion[];
  colors: ReturnType<typeof useAppTheme>['colors'];
  accent: ReturnType<typeof useAppTheme>['accent'];
  appearance: ReturnType<typeof useAppTheme>['appearance'];
  onApply: (accepted: RescheduleSuggestion[]) => void;
  onClose: () => void;
}) {
  const [accepted, setAccepted] = useState<Set<PlannerRecordId>>(new Set());

  // Pre-select all on open
  useEffect(() => {
    if (visible) setAccepted(new Set(suggestions.map(s => s.task.id)));
  }, [visible, suggestions]);

  const toggle = (id: PlannerRecordId) => {
    setAccepted(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  const accepted_list = suggestions.filter(s => accepted.has(s.task.id));
  const rs = rescheduleStyles(colors, accent, appearance);

  return (
    <SheetModal visible={visible} animationType={modalAnimation(appearance.reducedMotion, 'slide')} onRequestClose={onClose}>
      <View style={rs.container}>
        {/* Header */}
        <View style={rs.header}>
          <TouchableOpacity onPress={onClose}>
            <Text style={[rs.headerBtn, { color: colors.textSecondary }]}>Cancel</Text>
          </TouchableOpacity>
          <Text style={rs.title}>Optimize Schedule</Text>
          <TouchableOpacity
            onPress={() => onApply(accepted_list)}
            disabled={accepted_list.length === 0}
          >
            <Text style={[rs.headerBtn, { color: accepted_list.length > 0 ? accent.primary : colors.textMuted, fontWeight: '600' }]}>
              Apply {accepted_list.length > 0 ? `(${accepted_list.length})` : ''}
            </Text>
          </TouchableOpacity>
        </View>

        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 20 }}>
          {/* Summary */}
          <View style={[rs.infoBox, { backgroundColor: accent.light ?? '#E8F5E9' }]}>
            <Ionicons name="information-circle-outline" size={18} color={accent.primary} />
            <Text style={[rs.infoText, { color: accent.primary }]}>
              {overloadedDays.length === 1
                ? `${overloadedDays[0].tasks.length} tasks are due on ${friendlyDate(overloadedDays[0].date)}.`
                : `${overloadedDays.length} days have 3+ tasks due.`}
              {' '}High-priority tasks stay; lower-priority ones are pulled to earlier free days.
            </Text>
          </View>

          {/* Overloaded days summary */}
          {overloadedDays.map(day => (
            <View key={day.date} style={rs.dayBlock}>
              <View style={rs.dayHeader}>
                <Ionicons name="calendar-outline" size={15} color={colors.textSecondary} />
                <Text style={[rs.dayLabel, { color: colors.text }]}>
                  {friendlyDate(day.date)} — {day.tasks.length} tasks
                </Text>
              </View>
              {day.tasks.map(t => {
                const ep = getEffectivePriority(t);
                return (
                  <Text key={t.id} style={[rs.dayTask, { color: colors.textSecondary }]}>
                    • {t.title}{ep.wasEscalated ? '  ↑ escalated' : ''}
                  </Text>
                );
              })}
            </View>
          ))}

          {/* Suggestions */}
          {suggestions.length > 0 ? (
            <>
              <Text style={[rs.sectionLabel, { color: colors.textSecondary }]}>
                SUGGESTED MOVES
              </Text>
              {suggestions.map(s => {
                const isOn = accepted.has(s.task.id);
                return (
                  <TouchableOpacity
                    key={s.task.id}
                    style={[rs.suggestionRow, {
                      backgroundColor: isOn ? (accent.light ?? '#E8F5E9') : colors.surfaceVariant,
                      borderColor: isOn ? accent.primary : colors.border,
                    }]}
                    onPress={() => toggle(s.task.id)}
                    activeOpacity={0.7}
                  >
                    <View style={[rs.checkbox, {
                      backgroundColor: isOn ? accent.primary : 'transparent',
                      borderColor: isOn ? accent.primary : colors.border,
                    }]}>
                      {isOn && <Ionicons name="checkmark" size={12} color="#FFF" />}
                    </View>
                    <View style={{ flex: 1, marginLeft: 12 }}>
                      <Text style={[rs.suggestionTitle, { color: colors.text }]} numberOfLines={1}>
                        {s.task.title}
                      </Text>
                      <View style={rs.moveRow}>
                        <Text style={[rs.moveDate, { color: colors.error }]}>{friendlyDate(s.from)}</Text>
                        <Ionicons name="arrow-forward" size={13} color={colors.textMuted} style={{ marginHorizontal: 6 }} />
                        <Text style={[rs.moveDate, { color: accent.primary }]}>{friendlyDate(s.to)}</Text>
                      </View>
                    </View>
                    <View style={[rs.priorityDot, {
                      backgroundColor:
                        s.task.priority === 'high' ? '#D57272'
                          : s.task.priority === 'medium' ? '#EDC78F' : '#8BD4A0',
                    }]} />
                  </TouchableOpacity>
                );
              })}
            </>
          ) : (
            <View style={rs.noSuggestions}>
              <Ionicons name="checkmark-circle-outline" size={40} color={accent.primary} />
              <Text style={[rs.noSuggestionsText, { color: colors.textSecondary }]}>
                No nearby dates available. Try adjusting due dates manually.
              </Text>
            </View>
          )}
        </ScrollView>

        {/* Bottom action */}
        {suggestions.length > 0 && (
          <View style={[rs.bottomBar, { borderTopColor: colors.border }]}>
            <TouchableOpacity
              style={[rs.applyBtn, { backgroundColor: accepted_list.length > 0 ? accent.primary : colors.surfaceVariant }]}
              onPress={() => onApply(accepted_list)}
              disabled={accepted_list.length === 0}
            >
              <Ionicons name="shuffle-outline" size={18} color={accepted_list.length > 0 ? '#FFF' : colors.textMuted} />
              <Text style={[rs.applyBtnText, { color: accepted_list.length > 0 ? '#FFF' : colors.textMuted }]}>
                Move {accepted_list.length} Task{accepted_list.length !== 1 ? 's' : ''}
              </Text>
            </TouchableOpacity>
          </View>
        )}
      </View>
    </SheetModal>
  );
}

// ─── Task create/edit modal ──────────────────────────────────────────────────

function TaskModal({
  visible, task, draft, categories, colors, accent, appearance, defaultPriority, defaultCategory,
  onSave, onClose,
}: {
  visible: boolean;
  task: Task | null;
  /** What a link arrived with, used only when creating. */
  draft: LinkDraft;
  categories: Category[];
  colors: ReturnType<typeof useAppTheme>['colors'];
  accent: ReturnType<typeof useAppTheme>['accent'];
  appearance: ReturnType<typeof useAppTheme>['appearance'];
  defaultPriority: string;
  defaultCategory: string;
  onSave: (form: Partial<Task>) => Promise<void>;
  onClose: () => void;
}) {
  const [title, setTitle] = useState('');
  const [titleError, setTitleError] = useState(false);
  const { submit, busy, showBusy, error, setError } = useSubmit();
  const [dueDate, setDueDate] = useState('');
  const [dueTime, setDueTime] = useState('');
  const [approvedForAi, setApprovedForAi] = useState(true);
  const [keepScheduled, setKeepScheduled] = useState(false);
  const [priority, setPriority] = useState<Task['priority']>('medium');
  const [category, setCategory] = useState('Homework');
  const [tagIds, setTagIds] = useState<NonNullable<Task['tagIds']>>([]);
  const [notes, setNotes] = useState('');

  useEffect(() => {
    if (visible) {
      setTitle(task?.title || draft.title);
      setDueDate(task?.dueDate || draft.date || localDateStr());
      setDueTime(task?.dueTime || draft.time);
      setApprovedForAi(task?._approvedForAi ?? true);
      setKeepScheduled(task?.keepScheduled ?? false);
      setPriority((task?.priority || draft.priority || defaultPriority) as Task['priority']);
      setCategory(task?.category || draft.category || defaultCategory);
      setTagIds(task?.tagIds ?? []);
      setNotes(task?.notes || draft.notes);
      setTitleError(false);
      setError('');
    }
  }, [visible, task]);

  // Normalise on save so "9:30" becomes "09:30" instead of a 422 from the API.
  const parsedTime = parseTimeInput(dueTime);

  const handleSubmit = () => {
    if (parsedTime.error) return;
    if (!title.trim()) {
      setTitleError(true);
      return;
    }
    submit(() => onSave({
      title: title.trim(), dueDate, dueTime: parsedTime.value ?? '',
      priority, category, notes, tagIds, _approvedForAi: approvedForAi,
      keepScheduled,
    }));
  };

  const ms = modalStyles(colors, accent, appearance);

  return (
    <SheetModal visible={visible} animationType={modalAnimation(appearance.reducedMotion, 'slide')} onRequestClose={onClose}>
      <View style={ms.container}>
        <View style={ms.header}>
          <TouchableOpacity onPress={onClose}>
            <Text style={[ms.cancelText, { color: colors.textSecondary }]}>Cancel</Text>
          </TouchableOpacity>
          <Text style={ms.headerTitle}>{task ? 'Edit Task' : 'New Task'}</Text>
          <SheetSaveButton
            label={task ? 'Save' : 'Add'}
            onPress={handleSubmit}
            busy={busy}
            showBusy={showBusy}
            disabled={Boolean(parsedTime.error)}
          />
        </View>
        <SheetFormError message={error} />

        <ScrollView style={ms.form} keyboardShouldPersistTaps="handled">
          <Text style={ms.label}>Title</Text>
          <TextInput
            style={[ms.input, titleError ? { borderColor: colors.error } : null]}
            value={title}
            onChangeText={text => { setTitle(text); if (text.trim()) setTitleError(false); }}
            placeholder="What needs to be done?"
            placeholderTextColor={colors.textMuted}
            autoFocus
          />
          {titleError ? (
            <Text style={[ms.fieldError, { color: colors.error }]}>Add a title for the task</Text>
          ) : null}

          <Text style={ms.label}>Due Date</Text>
          <TextInput
            style={ms.input}
            value={dueDate}
            onChangeText={setDueDate}
            placeholder="YYYY-MM-DD"
            placeholderTextColor={colors.textMuted}
          />

          <Text style={ms.label}>Due Time</Text>
          <TextInput
            style={[ms.input, parsedTime.error ? { borderColor: colors.error } : null]}
            value={dueTime}
            onChangeText={setDueTime}
            placeholder="HH:MM (24h), optional"
            placeholderTextColor={colors.textMuted}
            keyboardType="numbers-and-punctuation"
            accessibilityLabel="Due time, 24-hour HH:MM"
          />
          {parsedTime.error ? (
            <Text style={[ms.fieldError, { color: colors.error }]}>{parsedTime.error}</Text>
          ) : null}

          <Text style={ms.label}>Priority</Text>
          <View style={ms.segmentRow}>
            {(['high', 'medium', 'low'] as const).map(p => (
              <TouchableOpacity
                key={p}
                style={[ms.segment, priority === p && { backgroundColor: accent.primary }]}
                onPress={() => setPriority(p)}
              >
                <Text style={[ms.segmentText, priority === p && { color: '#FFF' }]}>
                  {p.charAt(0).toUpperCase() + p.slice(1)}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          <Text style={ms.label}>Category</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={ms.chipScroll}>
            {categories.map(c => (
              <TouchableOpacity
                key={c.id}
                style={[ms.chip, category === c.name && { backgroundColor: accent.primary, borderColor: accent.primary }]}
                onPress={() => setCategory(c.name)}
              >
                <Text style={[ms.chipText, category === c.name && { color: '#FFF' }]}>{c.name}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>

          <View style={ms.aiRow}>
            <View style={{ flex: 1 }}>
              <Text style={ms.label}>Visible to the assistant</Text>
              <Text style={ms.aiHint}>
                Lets Bobby read this task when you ask about it. Turn it off to
                keep this one out of the index.
              </Text>
            </View>
            <Switch
              value={approvedForAi}
              onValueChange={setApprovedForAi}
              trackColor={{ true: accent.primary, false: colors.surfaceVariant }}
              accessibilityLabel="Visible to the assistant"
            />
          </View>

          <View style={ms.aiRow}>
            <View style={{ flex: 1 }}>
              <Text style={ms.label}>Keep where I put it</Text>
              <Text style={ms.aiHint}>
                Stops the app moving this task to an earlier day when a day gets
                crowded, and stops it turning urgent on its own as the date nears.
              </Text>
            </View>
            <Switch
              value={keepScheduled}
              onValueChange={setKeepScheduled}
              trackColor={{ true: accent.primary, false: colors.surfaceVariant }}
              accessibilityLabel="Keep where I put it"
            />
          </View>

          {visible && <TagPicker value={tagIds} onChange={setTagIds} />}
          <Text style={ms.label}>Notes</Text>
          <TextInput
            style={[ms.input, { height: 80, textAlignVertical: 'top' }]}
            value={notes}
            onChangeText={setNotes}
            placeholder="Additional details…"
            placeholderTextColor={colors.textMuted}
            multiline
          />
        </ScrollView>
      </View>
    </SheetModal>
  );
}

// ─── styles ──────────────────────────────────────────────────────────────────

function makeStyles(colors: ReturnType<typeof useAppTheme>['colors'], accent: ReturnType<typeof useAppTheme>['accent'], appearance: ReturnType<typeof useAppTheme>['appearance']) {
  return createStyles(appearance)({
    container: { flex: 1, backgroundColor: colors.background },
    headerBar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 20, paddingVertical: 10 },
    subtitle: { fontSize: 13, color: colors.textSecondary },
    addBtn: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, gap: 4 },
    addBtnText: { color: '#FFF', fontWeight: '600', fontSize: 14 },
    filterRow: { flexDirection: 'row', paddingHorizontal: 20, gap: 8, marginBottom: 8 },
    filterPill: { paddingHorizontal: 16, paddingVertical: 7, borderRadius: 20, backgroundColor: colors.surfaceVariant },
    filterText: { fontSize: 13, fontWeight: '500', color: colors.text },
    // Overload banner
    overloadBanner: { flexDirection: 'row', alignItems: 'center', marginHorizontal: 20, marginBottom: 10, padding: 12, borderRadius: 10, borderWidth: 1 },
    overloadTitle: { fontSize: 13, fontWeight: '600' },
    overloadSub: { fontSize: 12, marginTop: 1 },
    // List
    list: { paddingHorizontal: 20 },
    dateGroup: { marginBottom: 6 },
    dateGroupHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 6, marginBottom: 8 },
    dateGroupLabel: { fontSize: 13, fontWeight: '700', letterSpacing: 0.3, textTransform: 'uppercase' },
    card: { borderRadius: 12, padding: 14, marginBottom: 10, borderWidth: 1 },
    cardTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
    check: { width: 22, height: 22, borderRadius: 6, borderWidth: 2, alignItems: 'center', justifyContent: 'center', marginTop: 2, flexShrink: 0 },
    cardBody: { flex: 1 },
    titleRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
    cardTitle: { fontSize: 15, fontWeight: '600', marginBottom: 4 },
    badgeRow: { flexDirection: 'row', gap: 4, alignItems: 'center', flexShrink: 0 },
    escalateBadge: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 5, paddingVertical: 2, borderRadius: 5, gap: 2 },
    escalateBadgeText: { fontSize: 9, fontWeight: '700', color: '#FFF' },
    priorityBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6, borderWidth: 1 },
    priorityBadgeText: { fontSize: 10, fontWeight: '600' },
    cardMeta: { flexDirection: 'row', gap: 8 },
    cardMetaText: { fontSize: 12 },
    cardActions: { flexDirection: 'row', gap: 12, marginTop: 2, flexShrink: 0 },
    cardNotes: { fontSize: 13, marginTop: 8, opacity: 0.8 },
    empty: { alignItems: 'center', paddingTop: 60 },
    emptyTitle: { fontSize: 18, fontWeight: '600', marginTop: 12 },
    emptyText: { color: colors.textMuted, fontSize: 14, marginTop: 4 },
  });
}

function rescheduleStyles(colors: ReturnType<typeof useAppTheme>['colors'], accent: ReturnType<typeof useAppTheme>['accent'], appearance: ReturnType<typeof useAppTheme>['appearance']) {
  return createStyles(appearance)({
    container: { flex: 1, backgroundColor: colors.background },
    header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16, borderBottomWidth: 1, borderBottomColor: colors.border },
    title: { fontSize: 17, fontWeight: '600', color: colors.text },
    headerBtn: { fontSize: 16 },
    infoBox: { flexDirection: 'row', alignItems: 'flex-start', padding: 12, borderRadius: 10, marginBottom: 20, gap: 8 },
    infoText: { fontSize: 13, flex: 1, lineHeight: 18 },
    dayBlock: { backgroundColor: colors.surfaceVariant, borderRadius: 10, padding: 12, marginBottom: 12 },
    dayHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 6 },
    dayLabel: { fontSize: 14, fontWeight: '600' },
    dayTask: { fontSize: 13, marginBottom: 2, marginLeft: 4 },
    sectionLabel: { fontSize: 11, fontWeight: '700', letterSpacing: 0.8, marginBottom: 10, marginTop: 4 },
    suggestionRow: { flexDirection: 'row', alignItems: 'center', padding: 14, borderRadius: 12, marginBottom: 8, borderWidth: 1.5 },
    checkbox: { width: 22, height: 22, borderRadius: 6, borderWidth: 2, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
    suggestionTitle: { fontSize: 14, fontWeight: '600', marginBottom: 4 },
    moveRow: { flexDirection: 'row', alignItems: 'center' },
    moveDate: { fontSize: 12, fontWeight: '600' },
    priorityDot: { width: 10, height: 10, borderRadius: 5, flexShrink: 0 },
    noSuggestions: { alignItems: 'center', paddingVertical: 40, gap: 12 },
    noSuggestionsText: { fontSize: 14, textAlign: 'center' },
    bottomBar: { padding: 20, borderTopWidth: 1 },
    applyBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', padding: 16, borderRadius: 14, gap: 8 },
    applyBtnText: { fontSize: 16, fontWeight: '700' },
  });
}

function modalStyles(colors: ReturnType<typeof useAppTheme>['colors'], accent: ReturnType<typeof useAppTheme>['accent'], appearance: ReturnType<typeof useAppTheme>['appearance']) {
  return createStyles(appearance)({
    container: { flex: 1, backgroundColor: colors.background },
    header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16, borderBottomWidth: 1, borderBottomColor: colors.border },
    headerTitle: { fontSize: 17, fontWeight: '600', color: colors.text },
    cancelText: { fontSize: 16 },
    saveText: { fontSize: 16, fontWeight: '600' },
    form: { padding: 20 },
    label: { fontSize: 14, fontWeight: '500', color: colors.textSecondary, marginBottom: 6, marginTop: 16 },
    input: { backgroundColor: colors.surfaceVariant, borderRadius: 10, padding: 14, fontSize: 16, color: colors.text, borderWidth: 1, borderColor: colors.border },
    fieldError: { fontSize: 12, marginTop: 6 },
    aiRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 16 },
    aiHint: { fontSize: 12, color: colors.textMuted, marginTop: 2, lineHeight: 16 },
    segmentRow: { flexDirection: 'row', gap: 8 },
    segment: { flex: 1, paddingVertical: 10, borderRadius: 8, alignItems: 'center', backgroundColor: colors.surfaceVariant },
    segmentText: { fontSize: 14, fontWeight: '500', color: colors.text },
    chipScroll: { marginBottom: 8 },
    chip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20, borderWidth: 1, borderColor: colors.border, marginRight: 8, backgroundColor: colors.surfaceVariant },
    chipText: { fontSize: 13, fontWeight: '500', color: colors.text },
  });
}
