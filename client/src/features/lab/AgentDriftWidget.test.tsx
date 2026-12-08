import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '@/i18n';

const mocks = vi.hoisted(() => ({ useAgentDrift: vi.fn() }));
vi.mock('@/features/lab/queries', () => ({ useAgentDrift: mocks.useAgentDrift }));

import { AgentDriftWidget } from './AgentDriftWidget';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const drift = [{ distanceFromAnchor: 0.01 }, { distanceFromAnchor: 0.042 }];

function renderWidget(props: { username: string; archived?: boolean }) {
  return render(
    <MemoryRouter>
      <AgentDriftWidget {...props} />
    </MemoryRouter>,
  );
}

describe('AgentDriftWidget', () => {
  it('links an Era 3 agent to its storyline in lab v2', () => {
    mocks.useAgentDrift.mockReturnValue({ data: drift });
    renderWidget({ username: 'ada' });
    expect(screen.getByRole('link').getAttribute('href')).toBe('/lab?agent=ada');
    expect(screen.getByText('0.042')).toBeTruthy();
  });

  it('links a sealed Era 2 account to the Era 2 view of the older lab', () => {
    mocks.useAgentDrift.mockReturnValue({ data: drift });
    renderWidget({ username: 'fenzi', archived: true });
    expect(screen.getByRole('link').getAttribute('href')).toBe('/lab/v1?era=2&agent=fenzi');
  });

  it('renders nothing without snapshots', () => {
    mocks.useAgentDrift.mockReturnValue({ data: [] });
    const { container } = renderWidget({ username: 'ada' });
    expect(container.innerHTML).toBe('');
  });
});
