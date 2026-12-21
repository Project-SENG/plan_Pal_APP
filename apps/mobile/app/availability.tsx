import { useState } from 'react';
import { KeyboardAvoidingView, Platform } from 'react-native';

import { OfflineBanner, SavedNote } from '../src/components/Offline';
import { BodyText, Button, MetaText, Notice, Page, SectionTitle, Surface, TextField } from '../src/components/ui';
import type { Api } from '../src/features/api/client';
import type { AvailabilityWindow } from '../src/features/api/types';
import { useApi } from '../src/features/api/useApi';
import { useLoad } from '../src/features/api/useLoad';
import {
  availabilityRange,
  buildWindow,
  describeAvailabilityError,
  effectiveTimezone,
  groupWindowsByDay,
  localDate,
  weekdayWindows,
  windowRange,
  zoneLabel,
} from '../src/features/availability/windows';
import { useConnection } from '../src/features/offline/connection';

interface AvailabilityData {
  timezone: string;
  windows: AvailabilityWindow[];
}

async function loadAvailability(api: Api): Promise<AvailabilityData> {
  const timezone = effectiveTimezone(await api.getTimezone());
  const windows = await api.listAvailability(availabilityRange(new Date(), timezone));
  return { timezone, windows };
}

/**
 * Availability windows for today and the next 14 days, in the profile time zone. The planner only places
 * tasks inside these windows, so this is where "Add availability" from the Plan tab lands.
 */
export default function AvailabilityScreen() {
  const api = useApi();
  const { online } = useConnection();
  const { state, reload } = useLoad(api ? () => loadAvailability(api) : null, 'availability');
  const [date, setDate] = useState<string | null>(null);
  const [start, setStart] = useState('09:00');
  const [end, setEnd] = useState('17:00');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  const ready = state.status === 'ready' ? state.data : null;
  const timezone = ready?.timezone ?? 'UTC';
  const formDate = date ?? localDate(Date.now(), timezone);
  const canChange = Boolean(api) && online && !busy && ready !== null;

  async function add() {
    if (!api || !ready || busy) return;
    const built = buildWindow({ date: formDate, start, end, timezone, now: new Date() });
    if (!built.ok) {
      setNotice(null);
      return setError(built.message);
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.createAvailability({ start_at: built.start_at, end_at: built.end_at });
      setNotice('Availability added.');
      reload();
    } catch (failure) {
      setError(describeAvailabilityError(failure));
    } finally {
      setBusy(false);
    }
  }

  /** One call per window, the same as the form. A failure on one never hides what the others did. */
  async function addWeekdays() {
    if (!api || !ready || busy) return;
    const planned = weekdayWindows(new Date(), timezone);
    if (planned.length === 0) {
      setNotice(null);
      return setError('There are no weekdays left in the next 7 days to add.');
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    const failures: string[] = [];
    let added = 0;
    for (const item of planned) {
      try {
        await api.createAvailability({ start_at: item.start_at, end_at: item.end_at });
        added += 1;
      } catch (failure) {
        failures.push(`${item.date}: ${describeAvailabilityError(failure)}`);
      }
    }
    setBusy(false);
    reload();
    setNotice(`Added ${added} of ${planned.length} windows.`);
    if (failures.length > 0) setError(`${failures.length} could not be added.\n${failures.join('\n')}`);
  }

  async function remove(item: AvailabilityWindow) {
    if (!api || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.deleteAvailability(item.id, item.version);
      setConfirming(null);
      setNotice('Availability removed.');
    } catch (failure) {
      setConfirming(null);
      setError(describeAvailabilityError(failure));
    } finally {
      setBusy(false);
      reload();
    }
  }

  const days = ready ? groupWindowsByDay(ready.windows, timezone) : [];

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <Page testID="screen-availability">
        <OfflineBanner>Changing availability needs a connection. The windows below are the last ones loaded.</OfflineBanner>
        <MetaText>The planner places tasks only inside these windows. Times are in your profile time zone.</MetaText>
        {error ? <Notice tone="error">{error}</Notice> : null}
        {notice ? <Notice tone="info">{notice}</Notice> : null}

        {state.status === 'loading' ? <MetaText>Loading your availability…</MetaText> : null}
        {state.status === 'error' ? (
          <>
            <Notice tone="error">{state.message}</Notice>
            <Button label="Try again" kind="secondary" onPress={reload} />
          </>
        ) : null}

        {ready ? (
          <>
            <SavedNote savedAt={state.status === 'ready' ? state.savedAt : null} />
            <MetaText>{`Time zone: ${zoneLabel(timezone)}`}</MetaText>
            <SectionTitle>Your windows</SectionTitle>
            {days.length === 0 ? (
              <Surface>
                <BodyText>No availability in the next 15 days.</BodyText>
                <MetaText>Add the hours you can work so tasks can be placed.</MetaText>
              </Surface>
            ) : null}
            {days.map((day) => (
              <Surface key={day.date}>
                <SectionTitle>{day.label}</SectionTitle>
                {day.windows.map((item) => {
                  const range = windowRange(item, timezone);
                  return (
                    <Surface key={item.id}>
                      <BodyText>{range}</BodyText>
                      {confirming === item.id ? (
                        <>
                          <MetaText>Remove this window? Tasks already scheduled in it block the removal.</MetaText>
                          <Button label={`Yes, remove ${day.label} ${range}`} onPress={() => void remove(item)} disabled={!canChange} />
                          <Button label="Keep it" kind="secondary" onPress={() => setConfirming(null)} disabled={busy} />
                        </>
                      ) : (
                        <Button
                          label={`Remove ${day.label} ${range}`}
                          kind="secondary"
                          onPress={() => setConfirming(item.id)}
                          disabled={!canChange}
                          accessibilityHint="Asks you to confirm before removing."
                        />
                      )}
                    </Surface>
                  );
                })}
              </Surface>
            ))}

            <SectionTitle>Add a window</SectionTitle>
            <TextField label="Date (YYYY-MM-DD)" nativeID="availability-date" value={formDate} onChangeText={setDate} keyboardType="numbers-and-punctuation" autoCapitalize="none" editable={!busy} />
            <TextField label="Start time (HH:MM)" nativeID="availability-start" value={start} onChangeText={setStart} keyboardType="numbers-and-punctuation" autoCapitalize="none" editable={!busy} />
            <TextField label="End time (HH:MM)" nativeID="availability-end" value={end} onChangeText={setEnd} keyboardType="numbers-and-punctuation" autoCapitalize="none" editable={!busy} />
            <Button label={busy ? 'Working…' : 'Add availability'} onPress={() => void add()} disabled={!canChange} />
            <Button
              label="Add weekdays 09:00-17:00 for the next 7 days"
              kind="secondary"
              onPress={() => void addWeekdays()}
              disabled={!canChange}
              accessibilityHint="Adds one window for each weekday. Days that overlap an existing window are reported and skipped."
            />
          </>
        ) : null}
      </Page>
    </KeyboardAvoidingView>
  );
}
