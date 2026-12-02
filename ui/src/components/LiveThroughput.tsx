import { useEffect, useRef, useState } from 'react';
import { Box, Card, CardContent, Typography } from '@mui/material';
import { LineChart } from '@mui/x-charts/LineChart';

interface Point {
  /** Epoch ms (label formatted at render). */
  t: number;
  /** Bytes per second. */
  bps: number;
}

const MAX_POINTS = 120;

function fmtBps(bps: number): string {
  if (bps > 1024 * 1024) return `${(bps / 1024 / 1024).toFixed(2)} MB/s`;
  return `${(bps / 1024).toFixed(1)} KB/s`;
}

/**
 * Reactive live-throughput chart. Fed the current download rate on every
 * dashboard poll; keeps a rolling window (newest on the right) and re-renders.
 */
export default function LiveThroughput({ currentBytesPerSec }: { currentBytesPerSec: number }) {
  const [history, setHistory] = useState<Point[]>([]);
  const lastBps = useRef<number>(-1);

  useEffect(() => {
    if (currentBytesPerSec === lastBps.current) return;
    lastBps.current = currentBytesPerSec;
    setHistory((h) => {
      const next = [...h, { t: Date.now(), bps: currentBytesPerSec }];
      return next.length > MAX_POINTS ? next.slice(next.length - MAX_POINTS) : next;
    });
  }, [currentBytesPerSec]);

  const xs = history.map((_, i) => i);
  const ys = history.map((p) => p.bps / 1024); // KB/s

  return (
    <Card>
      <CardContent>
        <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', mb: 1 }}>
          <Typography variant="body2" color="text.secondary" sx={{ fontSize: '0.7rem', textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 700 }}>
            Live throughput
          </Typography>
          <Typography variant="body2" fontWeight={700} sx={{ fontVariantNumeric: 'tabular-nums' }}>
            {fmtBps(currentBytesPerSec)}
          </Typography>
        </Box>
        <LineChart
          height={170}
          series={[
            {
              data: ys,
              label: 'KB/s',
              color: '#7c9cff',
              curve: 'monotoneX',
              area: true,
              showMark: false,
            },
          ]}
          xAxis={[{ data: xs, scaleType: 'linear', hideTooltip: true }]}
          yAxis={[{ label: 'KB/s' }]}
          margin={{ top: 4, right: 8, bottom: 4, left: 8 }}
          slotProps={{ legend: { hidden: true } }}
          skipAnimation
        />
      </CardContent>
    </Card>
  );
}
