import { useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { Pressable } from 'react-native';

import { OfflineBanner, SavedNote } from '../../src/components/Offline';
import { BodyText, Button, EmptyState, MetaText, Notice, Page, SectionTitle, Surface } from '../../src/components/ui';
import type { Api } from '../../src/features/api/client';
import { describeError } from '../../src/features/api/errors';
import type { PlanProposal, ScheduleBlock } from '../../src/features/api/types';
import { useApi } from '../../src/features/api/useApi';
import { useLoad } from '../../src/features/api/useLoad';
import { useConnection } from '../../src/features/offline/connection';
import { groupByDay, newIdempotencyKey, planWindow, timeRange } from '../../src/features/planner/time';
import { useTheme } from '../../src/theme/useTheme';

interface PlanData {
  blocks: ScheduleBlock[];
  titles: Record<string, string>;
}

async function loadPlan(api: Api): Promise<PlanData> {
  const [schedule, tasks] = await Promise.all([api.listSchedule(planWindow(new Date())), api.listTasks({ status: 'open', limit: 50 })]);
  return { blocks: schedule.items, titles: Object.fromEntries(tasks.items.map((task) => [task.id, task.title])) };
}

export default function PlanScreen() {
  const router = useRouter();
  const api = useApi();
  const { state, reload } = useLoad(api ? () => loadPlan(api) : null, 'plan');
  const { online } = useConnection();
  const [proposal, setProposal] = useState<PlanProposal | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const keyRef = useRef(newIdempotencyKey());

  const titles = state.status === 'ready' ? state.data.titles : {};

  async function createPlan() {
    if (!api || busy) return;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const window = planWindow(new Date());
      const next = await api.proposePlan({ ...window, include_Q3: false, include_Q4: false });
      keyRef.current = newIdempotencyKey();
      setProposal(next);
      setSelected(next.placements.map((placement) => placement.id));
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (!api || !proposal || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.applyPlan(proposal, selected, keyRef.current);
      setDone(`Plan applied. ${selected.length} ${selected.length === 1 ? 'task' : 'tasks'} scheduled.`);
      setProposal(null);
      reload();
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  }

  function toggle(id: string) {
    setSelected((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  }

  return (
    <Page testID="screen-plan">
      <OfflineBanner>Planning needs a connection. Your schedule loads again when you are connected.</OfflineBanner>
      <Button label="Plan my week" onPress={() => void createPlan()} disabled={busy || !api || !online || proposal !== null} accessibilityHint="Suggests times for your prioritised tasks. Nothing is saved until you apply." />
      {error ? <Notice tone="error">{error}</Notice> : null}
      {done ? <Notice tone="info">{done}</Notice> : null}

      {proposal ? (
        <ProposalReview
          proposal={proposal}
          titles={titles}
          selected={selected}
          busy={busy}
          online={online}
          onToggle={toggle}
          onApply={() => void apply()}
          onAddAvailability={() => router.push('/availability')}
          onDiscard={() => {
            setProposal(null);
            setError(null);
          }}
        />
      ) : null}

      <SectionTitle>This week</SectionTitle>
      {state.status === 'loading' ? <MetaText>Loading your schedule…</MetaText> : null}
      {state.status === 'error' ? (
        <>
          <Notice tone="error">{state.message}</Notice>
          <Button label="Try again" kind="secondary" onPress={reload} />
        </>
      ) : null}
      {state.status === 'ready' ? <SavedNote savedAt={state.savedAt} /> : null}
      {state.status === 'ready' && state.data.blocks.length === 0 ? (
        <EmptyState title="Nothing scheduled" next="Plan your week to place your prioritised tasks." note={null} />
      ) : null}
      {state.status === 'ready'
        ? groupByDay(state.data.blocks).map((day) => (
            <Surface key={day.key}>
              <SectionTitle>{day.label}</SectionTitle>
              {day.blocks.map((block) => (
                <BodyText key={block.id}>{`${timeRange(block.start_at, block.end_at)}: ${titles[block.task_id] ?? 'Task'}`}</BodyText>
              ))}
            </Surface>
          ))
        : null}
    </Page>
  );
}

function ProposalReview({
  proposal,
  titles,
  selected,
  busy,
  online,
  onToggle,
  onApply,
  onAddAvailability,
  onDiscard,
}: {
  proposal: PlanProposal;
  titles: Record<string, string>;
  selected: string[];
  busy: boolean;
  online: boolean;
  onToggle: (id: string) => void;
  onApply: () => void;
  onAddAvailability: () => void;
  onDiscard: () => void;
}) {
  const theme = useTheme();
  return (
    <Surface>
      <SectionTitle>Proposed plan</SectionTitle>
      <MetaText>Choose what to keep. Nothing is saved until you apply.</MetaText>
      {proposal.warnings.map((warning) => (
        <Notice key={warning} tone="info">
          {warning}
        </Notice>
      ))}
      {proposal.placements.length === 0 ? <BodyText>No tasks could be placed.</BodyText> : null}
      {proposal.placements.map((placement) => {
        const checked = selected.includes(placement.id);
        const title = titles[placement.task_id] ?? 'Task';
        return (
          <Pressable
            key={placement.id}
            accessibilityRole="checkbox"
            accessibilityState={{ checked, disabled: busy }}
            accessibilityLabel={`${title}, ${timeRange(placement.start_at, placement.end_at)}`}
            disabled={busy}
            onPress={() => onToggle(placement.id)}
            style={{ minHeight: theme.touchTarget, justifyContent: 'center' }}
          >
            <BodyText>{`${checked ? 'Keep' : 'Skip'}: ${title}`}</BodyText>
            <MetaText>{timeRange(placement.start_at, placement.end_at)}</MetaText>
            {placement.explanation ? <MetaText>{placement.explanation}</MetaText> : null}
          </Pressable>
        );
      })}
      {proposal.unplaced.length > 0 ? <SectionTitle>Could not place</SectionTitle> : null}
      {proposal.unplaced.map((item) => (
        <MetaText key={item.task_id}>{`${titles[item.task_id] ?? 'Task'}: ${item.explanation || item.reason}`}</MetaText>
      ))}
      {proposal.unplaced.some((item) => item.reason === 'no_availability') ? (
        <>
          <MetaText>Some tasks could not be placed because you have no availability in this range.</MetaText>
          <Button label="Add availability" kind="secondary" onPress={onAddAvailability} disabled={busy} accessibilityHint="Opens the availability screen. This proposal stays here." />
        </>
      ) : null}
      <Button label="Apply selected" onPress={onApply} disabled={busy || !online || selected.length === 0} />
      <Button label="Discard plan" kind="secondary" onPress={onDiscard} disabled={busy} />
    </Surface>
  );
}
