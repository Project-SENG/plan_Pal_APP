import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useRef } from 'react';
import { Pressable } from 'react-native';

import { OfflineBanner, SavedNote } from '../../src/components/Offline';
import { BodyText, Button, MetaText, Notice, Page, SectionTitle, Surface } from '../../src/components/ui';
import type { Api } from '../../src/features/api/client';
import { listTaskPages } from '../../src/features/api/pages';
import type { Task } from '../../src/features/api/types';
import { useApi } from '../../src/features/api/useApi';
import { useLoad } from '../../src/features/api/useLoad';
import type { QuadrantId } from '../../src/theme/tokens';
import { useTheme } from '../../src/theme/useTheme';

const ORDER: readonly QuadrantId[] = ['Q1', 'Q2', 'Q3', 'Q4'];

/** Pages read per list: 1,000 open tasks. A longer list says that some tasks are not shown. */
export const MATRIX_MAX_PAGES = 20;

interface MatrixData {
  byQuadrant: Record<QuadrantId, Task[]>;
  unsorted: Task[];
  /** A list was longer than MATRIX_MAX_PAGES pages. */
  more: boolean;
}

/**
 * Open tasks per quadrant, plus the open tasks that have no priority yet. Every page is read (DC-053):
 * "Needs a priority" is all open tasks minus the placed ones, so a cut list would show prioritised
 * tasks there by mistake.
 */
async function loadMatrix(api: Api): Promise<MatrixData> {
  const [all, q1, q2, q3, q4] = await Promise.all([
    listTaskPages(api, { status: 'open' }, MATRIX_MAX_PAGES),
    ...ORDER.map((quadrant) => listTaskPages(api, { status: 'open', quadrant }, MATRIX_MAX_PAGES)),
  ]);
  const byQuadrant = { Q1: q1!.items, Q2: q2!.items, Q3: q3!.items, Q4: q4!.items };
  const placed = new Set(ORDER.flatMap((id) => byQuadrant[id].map((task) => task.id)));
  const more = [all, q1, q2, q3, q4].some((list) => list!.more);
  return { byQuadrant, unsorted: more ? [] : all!.items.filter((task) => !placed.has(task.id)), more };
}

/** Quadrants stack vertically on phones; labels are always written in text. */
export default function MatrixScreen() {
  const theme = useTheme();
  const router = useRouter();
  const api = useApi();
  const { state, reload } = useLoad(api ? () => loadMatrix(api) : null, 'matrix');

  // Priorities are changed on the task screen; coming back refreshes the matrix.
  const firstFocus = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (firstFocus.current) {
        firstFocus.current = false;
        return;
      }
      reload();
    }, [reload]),
  );

  const open = (task: Task) => router.push({ pathname: '/task/[id]', params: { id: task.id } });

  return (
    <Page testID="screen-matrix">
      <OfflineBanner>The matrix is not kept on this device. It loads again when you are connected.</OfflineBanner>
      {state.status === 'loading' ? <MetaText>Loading your matrix…</MetaText> : null}
      {state.status === 'error' ? (
        <>
          <Notice tone="error">{state.message}</Notice>
          <Button label="Try again" kind="secondary" onPress={reload} />
        </>
      ) : null}
      {state.status === 'ready' ? <SavedNote savedAt={state.savedAt} /> : null}
      {state.status === 'ready' && state.data.more ? <Notice tone="info">You have more than 1,000 open tasks. Some are not shown here. Open Tasks to see all of them.</Notice> : null}
      {ORDER.map((id) => {
        const tasks = state.status === 'ready' ? state.data.byQuadrant[id] : [];
        return (
          <Surface key={id} edgeColor={theme.quadrant[id].edgeColor}>
            <SectionTitle>{`${id} · ${theme.quadrant[id].label}`}</SectionTitle>
            {state.status === 'ready' && tasks.length === 0 ? <MetaText>No tasks in this quadrant.</MetaText> : null}
            {state.status === 'error' ? <MetaText>Not loaded.</MetaText> : null}
            {tasks.map((task) => (
              <TaskLink key={task.id} task={task} onOpen={open} />
            ))}
          </Surface>
        );
      })}
      {state.status === 'ready' && state.data.unsorted.length > 0 ? (
        <Surface>
          <SectionTitle>Needs a priority</SectionTitle>
          {state.data.unsorted.map((task) => (
            <TaskLink key={task.id} task={task} onOpen={open} />
          ))}
        </Surface>
      ) : null}
    </Page>
  );
}

function TaskLink({ task, onOpen }: { task: Task; onOpen: (task: Task) => void }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={task.title}
      accessibilityHint="Opens the task to change its priority"
      style={{ minHeight: theme.touchTarget, justifyContent: 'center' }}
      onPress={() => onOpen(task)}
    >
      <BodyText>{task.title}</BodyText>
    </Pressable>
  );
}
