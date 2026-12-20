import { Slot } from 'expo-router';
import { fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import CommandScreen from '../../app/command';

const mockApi = {
  interpretCommand: jest.fn(),
  patchCommand: jest.fn(),
  confirmCommand: jest.fn(),
};
jest.mock('../features/api/useApi', () => ({ useApi: () => mockApi }));

const metrics = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 47, left: 0, right: 0, bottom: 34 } };

function Shell() {
  return (
    <SafeAreaProvider initialMetrics={metrics}>
      <Slot />
    </SafeAreaProvider>
  );
}

async function renderCommand() {
  return renderRouter({ _layout: Shell, index: CommandScreen });
}

const draft = {
  id: 'c1',
  version: 1,
  intent: 'create_task',
  payload: { title: 'Submit assignment' },
  candidates: [],
  clarification_questions: [],
  expires_at: '2026-12-17T12:00:00.000Z',
};
const task = { id: 't1', title: 'Submit assignment', status: 'open', version: 1 };

async function typeCommand(text: string) {
  await fireEvent.changeText(screen.getByLabelText('Command'), text);
  await fireEvent.press(screen.getByRole('button', { name: 'Interpret command' }));
}

beforeEach(() => {
  Object.values(mockApi).forEach((fn) => fn.mockReset());
});

describe('command screen', () => {
  it('cannot interpret an empty command', async () => {
    await renderCommand();
    expect(screen.getByRole('button', { name: 'Interpret command' }).props.accessibilityState.disabled).toBe(true);
    expect(mockApi.interpretCommand).not.toHaveBeenCalled();
  });

  it('shows what was understood and changes nothing until confirm', async () => {
    mockApi.interpretCommand.mockResolvedValue(draft);
    await renderCommand();
    await typeCommand('Add a task to submit the assignment');

    expect(await screen.findByText('Add a task')).toBeTruthy();
    expect(screen.getByText('Nothing changes until you confirm.')).toBeTruthy();
    expect(screen.getByText('Title: Submit assignment')).toBeTruthy();
    expect(mockApi.interpretCommand).toHaveBeenCalledWith('Add a task to submit the assignment', expect.any(String));
    expect(mockApi.confirmCommand).not.toHaveBeenCalled();
  });

  it('confirms and reports the result', async () => {
    mockApi.interpretCommand.mockResolvedValue(draft);
    mockApi.confirmCommand.mockResolvedValue({ kind: 'task', value: task });
    await renderCommand();
    await typeCommand('Add a task to submit the assignment');
    await screen.findByText('Add a task');

    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(mockApi.confirmCommand).toHaveBeenCalledTimes(1));
    const [confirmed, key] = mockApi.confirmCommand.mock.calls[0] as [typeof draft, string];
    expect(confirmed.id).toBe('c1');
    expect(key.length).toBeGreaterThan(10);
    expect(await screen.findByText('Saved: Submit assignment')).toBeTruthy();
    expect(mockApi.patchCommand).not.toHaveBeenCalled();
  });

  it('saves an edited title before confirming', async () => {
    mockApi.interpretCommand.mockResolvedValue(draft);
    mockApi.patchCommand.mockResolvedValue({ ...draft, version: 2, payload: { title: 'Submit revised assignment' } });
    mockApi.confirmCommand.mockResolvedValue({ kind: 'task', value: { ...task, title: 'Submit revised assignment' } });
    await renderCommand();
    await typeCommand('Add a task to submit the assignment');
    await screen.findByText('Add a task');

    await fireEvent.changeText(screen.getByLabelText('Title'), 'Submit revised assignment');
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => expect(mockApi.confirmCommand).toHaveBeenCalledTimes(1));
    expect(mockApi.patchCommand).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1', version: 1 }), {
      edited_payload: { title: 'Submit revised assignment' },
    });
    expect((mockApi.confirmCommand.mock.calls[0] as [{ version: number }])[0].version).toBe(2);
    expect(await screen.findByText('Saved: Submit revised assignment')).toBeTruthy();
  });

  it('asks which task when more than one matches, and cannot confirm until one is chosen', async () => {
    const ambiguous = {
      ...draft,
      intent: 'complete_task',
      payload: null,
      candidates: [
        { task_id: 'a', title: 'Pay rent', version: 1 },
        { task_id: 'b', title: 'Pay phone bill', version: 1 },
      ],
      clarification_questions: [{ id: 'task', question: 'Which task do you mean?' }],
    };
    mockApi.interpretCommand.mockResolvedValue(ambiguous);
    mockApi.patchCommand.mockResolvedValue({ ...ambiguous, version: 2, payload: { task_id: 'b', expected_task_version: 1 }, candidates: [], clarification_questions: [] });
    await renderCommand();
    await typeCommand('Complete the pay task');

    expect(await screen.findByText('Which task do you mean?')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm' }).props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(screen.getByRole('button', { name: 'Pay phone bill' }));
    await waitFor(() => expect(mockApi.patchCommand).toHaveBeenCalledWith(expect.anything(), { selected_task_id: 'b' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm' }).props.accessibilityState.disabled).toBe(false));
  });

  it('explains a draft that is out of date and keeps it for another try', async () => {
    const { ApiError } = jest.requireActual('../features/identity/session') as typeof import('../features/identity/session');
    mockApi.interpretCommand.mockResolvedValue(draft);
    mockApi.confirmCommand.mockRejectedValue(new ApiError('expired', 409, 'EXPIRED_PROPOSAL', null));
    await renderCommand();
    await typeCommand('Add a task to submit the assignment');
    await screen.findByText('Add a task');
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('This suggestion is out of date. Start again.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Change command' })).toBeTruthy();
  });

  it('keeps the typed command when interpreting is rate limited, so it can be sent again', async () => {
    const { ApiError } = jest.requireActual('../features/identity/session') as typeof import('../features/identity/session');
    mockApi.interpretCommand.mockRejectedValue(new ApiError('limited', 429, 'RATE_LIMITED', null));
    await renderCommand();
    await typeCommand('Add a task to submit the assignment');
    expect(await screen.findByText('Too many requests. Try again in a moment.')).toBeTruthy();
    expect(screen.getByLabelText('Command').props.value).toBe('Add a task to submit the assignment');
  });

  it('keeps the draft when confirming is rate limited or out of quota, so it can be confirmed again', async () => {
    const { ApiError } = jest.requireActual('../features/identity/session') as typeof import('../features/identity/session');
    mockApi.interpretCommand.mockResolvedValue(draft);
    mockApi.confirmCommand.mockRejectedValueOnce(new ApiError('quota', 429, 'QUOTA_EXHAUSTED', null));
    await renderCommand();
    await typeCommand('Add a task to submit the assignment');
    await screen.findByText('Add a task');
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Too many requests. Try again in a moment.')).toBeTruthy();
    expect(screen.getByText('Title: Submit assignment')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeTruthy();
  });

  it('Change command goes back to typing', async () => {
    mockApi.interpretCommand.mockResolvedValue(draft);
    await renderCommand();
    await typeCommand('Add a task to submit the assignment');
    await screen.findByText('Add a task');
    await fireEvent.press(screen.getByRole('button', { name: 'Change command' }));
    expect(await screen.findByText('What do you want to do?')).toBeTruthy();
  });
});
