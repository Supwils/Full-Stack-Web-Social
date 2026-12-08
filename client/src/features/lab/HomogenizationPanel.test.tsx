import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

vi.mock('@/features/lab/api', () => ({ getHomogenization: vi.fn() }));

import * as api from '@/features/lab/api';
import { HomogenizationPanel } from './HomogenizationPanel';

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <HomogenizationPanel era={3} range="30d" />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('HomogenizationPanel', () => {
  it('shows a failed read as an error, not as "waiting for samples"', async () => {
    vi.mocked(api.getHomogenization).mockRejectedValue(new Error('boom'));
    renderPanel();
    expect(await screen.findByText('Convergence trend unavailable right now.')).toBeTruthy();
    expect(screen.queryByText('waiting for samples')).toBeNull();
    expect(screen.queryByText('—')).toBeNull();
  });

  it('shows the current cohesion once the read lands', async () => {
    vi.mocked(api.getHomogenization).mockResolvedValue({
      current: { personaCohesion: 0.5123, behaviorCohesion: 0.4321, n: 20 },
      points: [],
    });
    renderPanel();
    expect(await screen.findByText('0.512')).toBeTruthy();
    expect(screen.queryByText('Convergence trend unavailable right now.')).toBeNull();
  });
});
