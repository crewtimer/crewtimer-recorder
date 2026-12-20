import { fireEvent, render, screen } from '@testing-library/react';
import {
  createTheme,
  getContrastRatio,
  ThemeProvider,
} from '@mui/material/styles';
import CaptureHealthPanel from './CaptureHealthPanel';
import { captureHistory } from './CaptureHealth';

jest.mock('./RecorderData', () => ({
  useCaptureHealthExpanded: () => jest.requireActual('react').useState(false),
  useRecordingStatus: () => [{ healthSerial: 'A', readerRunning: true }],
}));
test.each(['light', 'dark'] as const)(
  'renders readable histories and switches ranges in %s mode',
  (mode) => {
    const sample = {
      timeMs: 1000,
      monoMs: 1000,
      seconds: 1,
      frames: 46,
      targetFps: 47.16,
      missing: 1,
      incomplete: 1,
      queueDrops: 0,
      underruns: 0,
      resends: 300,
      gapMs: 43,
      disconnects: 0,
    };
    captureHistory.append('A', [
      sample,
      { ...sample, monoMs: 65000, timeMs: 65000, missing: 0 },
    ]);
    const paper = mode === 'dark' ? '#151A1F' : '#FFFFFF';
    const theme = createTheme({ palette: { mode, background: { paper } } });
    render(
      <ThemeProvider theme={theme}>
        <CaptureHealthPanel />
      </ThemeProvider>,
    );
    const toggle = screen.getByRole('button', { name: 'Capture health' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByRole('img')).toHaveLength(0);
    expect(screen.getByText('0.000% loss')).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const charts = screen.getAllByRole('img');
    expect(charts).toHaveLength(5);
    charts.forEach((chart) => {
      expect(chart.style.background).toBe('transparent');
      const bars = chart.querySelector('path:last-child');
      const color = bars?.getAttribute('fill') ?? '';
      expect(getContrastRatio(color, paper)).toBeGreaterThanOrEqual(4.5);
    });
    expect(screen.getByText('0.000% loss')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '5m' }));
    expect(screen.getByText('1.075% loss')).toBeTruthy();
    expect(screen.getByText('600')).toBeTruthy();
    expect(screen.getByText('5s per bar')).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByText('Export CSV')).toBeNull();
    expect(screen.getByText('1.075% loss')).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByText('5s per bar')).toBeTruthy();
  },
);
