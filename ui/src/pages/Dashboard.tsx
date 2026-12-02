import { useMemo } from 'react';
import {
  Alert,
  Box,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  LinearProgress,
  List,
  ListItem,
  ListItemText,
  Stack,
  Typography,
} from '@mui/material';
import type { Stats } from '../api/client';
import LiveThroughput from '../components/LiveThroughput';

const MB = 1024 * 1024;

function fmtSpeed(bps: number): string {
  if (bps > MB) return `${(bps / MB).toFixed(2)} MB/s`;
  if (bps > 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

function fmtBytes(b: number): string {
  if (b >= 2 ** 30) return `${(b / 2 ** 30).toFixed(2)} GB`;
  if (b >= MB) return `${(b / MB).toFixed(0)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${b} B`;
}

/** Compact AIOStreams-style stat card. */
function Stat({
  label,
  value,
  hint,
  intent,
}: {
  label: string;
  value: string | number;
  hint?: string;
  intent?: 'ok' | 'warn' | 'err';
}) {
  const color =
    intent === 'ok' ? 'secondary.main' : intent === 'warn' ? 'warning.main' : intent === 'err' ? 'error.main' : 'text.primary';
  return (
    <Card sx={{ p: 0 }}>
      <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
        <Typography variant="overline" color="text.secondary" className="section-label" sx={{ mb: 0.25 }}>
          {label}
        </Typography>
        <Typography variant="h3" component="div" sx={{ color, fontVariantNumeric: 'tabular-nums' }}>
          {value}
        </Typography>
        {hint && <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25 }}>{hint}</Typography>}
      </CardContent>
    </Card>
  );
}

export default function Dashboard({
  stats,
  error,
}: {
  stats: Stats | null;
  error: string | null;
}) {
  const tiles = stats?.tiles;
  const streams = stats?.streams ?? [];
  const recent = stats?.sessions ?? [];
  const providers = stats?.providers ?? [];

  const lastMinuteBps = useMemo(() => (tiles ? (tiles.bytesLastMinute || 0) / 60 : 0), [tiles]);

  if (error) return <Alert severity="error" sx={{ py: 0 }}>Live stats unavailable: {error}</Alert>;
  if (!stats || !tiles) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
        <CircularProgress size={24} />
      </Box>
    );
  }

  return (
    <Stack spacing={1.5}>
      <Typography variant="overline" className="section-label" sx={{ px: 0.5 }}>Live network</Typography>

      <Box className="grid-2">
        <Stat label="Active streams" value={tiles.activeStreams} hint="read streams serving" />
        <Stat label="Current speed" value={fmtSpeed(tiles.currentBytesPerSec)} hint="downloading now" intent={tiles.currentBytesPerSec > 0 ? 'ok' : undefined} />
        <Stat label="Peak speed" value={fmtSpeed(tiles.peakBytesPerSec)} hint="highest observed" />
        <Stat label="Last minute" value={fmtSpeed(lastMinuteBps)} hint="avg, trailing 60s" />
      </Box>

      <Card>
        <CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
          <Stack direction="row" spacing={1.5} sx={{ flexWrap: 'wrap', color: 'text.secondary', fontSize: '0.72rem' }}>
            <Box><b>{tiles.articlesLastMinute}</b> articles/60s</Box>
            <Box sx={{ color: tiles.errorsLastMinute ? 'error.main' : 'text.secondary' }}><b>{tiles.errorsLastMinute}</b> errors/60s</Box>
            <Box><b>{fmtBytes(tiles.bytesLastMinute)}</b> downloaded/60s</Box>
          </Stack>
        </CardContent>
      </Card>

      <LiveThroughput currentBytesPerSec={tiles.currentBytesPerSec} />

      {/* Now streaming */}
      <Box>
        <Typography variant="overline" className="section-label" sx={{ px: 0.5 }}>Now streaming</Typography>
        {streams.length === 0 ? (
          <Card><CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
            <Typography variant="body2" color="text.secondary">Nothing is playing right now.</Typography>
          </CardContent></Card>
        ) : (
          <Card>
            <List dense disablePadding>
              {streams.map((s, i) => {
                const pct = s.size > 0 ? Math.min(100, (s.bytesServed / s.size) * 100) : 0;
                return (
                  <ListItem key={s.id} divider={i < streams.length - 1} sx={{ px: 1.25, py: 1, display: 'block' }}>
                    <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 0.5 }}>
                      <Chip size="small" label="Live" color="primary" variant="outlined" />
                      <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0, fontWeight: 600 }}>{s.filename || 'Stream'}</Typography>
                      <Typography variant="caption" sx={{ fontVariantNumeric: 'tabular-nums', color: 'text.secondary' }}>{fmtSpeed(s.bytesPerSec)}</Typography>
                    </Stack>
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.5 }}>
                      {fmtBytes(s.bytesServed)} / {fmtBytes(s.size)} · {pct.toFixed(1)}%
                    </Typography>
                    <LinearProgress variant="determinate" value={Math.max(0, Math.min(100, pct))} sx={{ height: 4, borderRadius: 99 }} />
                  </ListItem>
                );
              })}
            </List>
          </Card>
        )}
      </Box>

      {/* Per-provider */}
      {providers.length > 0 && (
        <Box>
          <Typography variant="overline" className="section-label" sx={{ px: 0.5 }}>Providers</Typography>
          <Card>
            <List dense disablePadding>
              {providers.map((p, i) => (
                <ListItem key={p.providerId} divider={i < providers.length - 1} sx={{ px: 1.25, py: 0.75 }}>
                  <ListItemText
                    primary={<Typography variant="body2" fontWeight={600} noWrap>{p.providerId}</Typography>}
                    secondary={
                      <Typography variant="caption" color="text.secondary" component="span">
                        {fmtSpeed(p.bytesPerSec)} · {fmtBytes(p.bytesDownloaded)} · {(p.successRate * 100).toFixed(0)}% ok
                        {p.inFlight ? ` · ${p.inFlight} in-flight` : ''}
                        {p.missingSegments ? ` · ${p.missingSegments} missing` : ''}
                      </Typography>
                    }
                  />
                  <Typography variant="caption" color="text.secondary" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                    {Math.round(p.avgLatencyMs)} ms
                  </Typography>
                </ListItem>
              ))}
            </List>
          </Card>
        </Box>
      )}

      {/* Recent */}
      <Box>
        <Typography variant="overline" className="section-label" sx={{ px: 0.5 }}>Recent</Typography>
        {recent.length === 0 ? (
          <Card><CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
            <Typography variant="body2" color="text.secondary">No recent plays yet.</Typography>
          </CardContent></Card>
        ) : (
          <Card>
            <List dense disablePadding>
              {recent.map((s, i) => (
                <ListItem key={s.hash} divider={i < recent.length - 1} sx={{ px: 1.25, py: 0.75 }}>
                  <ListItemText
                    primary={<Typography variant="body2" noWrap fontWeight={600}>{s.filename}</Typography>}
                    secondary={<Typography variant="caption" color="text.secondary" component="span">Ready to resume</Typography>}
                  />
                  <Typography variant="caption" color="text.secondary" sx={{ fontVariantNumeric: 'tabular-nums' }}>{fmtBytes(s.size)}</Typography>
                </ListItem>
              ))}
            </List>
          </Card>
        )}
      </Box>
    </Stack>
  );
}
