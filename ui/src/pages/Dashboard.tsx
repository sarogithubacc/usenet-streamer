import { useMemo } from 'react';
import {
  Alert,
  Box,
  ButtonBase,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  List,
  ListItem,
  ListItemText,
  Stack,
  Typography,
} from '@mui/material';
import type { LiveStream, Stats } from '../api/client';
import LiveThroughput from '../components/LiveThroughput';

const MB = 1024 * 1024;

function fmtSpeed(bps: number): string {
  if (bps > 1024) return `${(bps / MB).toFixed(2)} MB/s`;
  return `${(bps / 1024).toFixed(1)} KB/s`;
}

export default function Dashboard({
  stats,
  error,
  onOpenStream,
}: {
  stats: Stats | null;
  error: string | null;
  onOpenStream: (s: LiveStream) => void;
}) {
  const tiles = stats?.tiles;
  const streams = stats?.streams ?? [];
  const recent = stats?.sessions ?? [];

  const lastMinuteBps = useMemo(
    () => (tiles ? (tiles.bytesLastMinute || 0) / 60 / MB : 0),
    [tiles]
  );

  if (error) {
    return <Alert severity="error">Live stats unavailable: {error}</Alert>;
  }
  if (!stats || !tiles) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
        <CircularProgress />
      </Box>
    );
  }

  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant="h2" sx={{ fontSize: '0.74rem', textTransform: 'uppercase', letterSpacing: '0.09em', color: 'text.secondary', mb: 1.5, fontWeight: 700 }}>
          Live network
        </Typography>
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
            gap: 1.5,
          }}
        >
          <Card>
            <CardContent>
              <Typography variant="body2" color="text.secondary" sx={{ fontSize: '0.7rem', textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 700 }}>
                Active streams
              </Typography>
              <Typography variant="h3" fontWeight={750}>{tiles.activeStreams}</Typography>
              <Typography variant="caption" color="text.secondary">read streams serving right now</Typography>
            </CardContent>
          </Card>
          <Card>
            <CardContent>
              <Typography variant="body2" color="text.secondary" sx={{ fontSize: '0.7rem', textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 700 }}>
                Current speed
              </Typography>
              <Typography variant="h3" fontWeight={750}>{fmtSpeed(tiles.currentBytesPerSec)}</Typography>
              <Typography variant="caption" color="text.secondary">downloading now</Typography>
            </CardContent>
          </Card>
          <Card>
            <CardContent>
              <Typography variant="body2" color="text.secondary" sx={{ fontSize: '0.7rem', textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 700 }}>
                Peak speed
              </Typography>
              <Typography variant="h3" fontWeight={750}>{fmtSpeed(tiles.peakBytesPerSec)}</Typography>
              <Typography variant="caption" color="text.secondary">highest observed</Typography>
            </CardContent>
          </Card>
          <Card>
            <CardContent>
              <Typography variant="body2" color="text.secondary" sx={{ fontSize: '0.7rem', textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 700 }}>
                Last minute
              </Typography>
              <Typography variant="h3" fontWeight={750}>{fmtSpeed(lastMinuteBps)}</Typography>
              <Typography variant="caption" color="text.secondary">avg throughput, trailing 60s</Typography>
            </CardContent>
          </Card>
        </Box>
        <Typography variant="body2" sx={{ mt: 1.5, color: 'text.secondary' }}>
          Articles fetched (last 60s): {tiles.articlesLastMinute} · Errors: {tiles.errorsLastMinute}
        </Typography>
      </Box>

      <LiveThroughput currentBytesPerSec={tiles.currentBytesPerSec} />

      <Box>
        <Typography variant="h2" sx={{ fontSize: '0.74rem', textTransform: 'uppercase', letterSpacing: '0.09em', color: 'text.secondary', mb: 1.5, fontWeight: 700 }}>
          Now streaming
        </Typography>
        {streams.length === 0 ? (
          <Typography color="text.secondary">Nothing is playing right now. Start something from Watch.</Typography>
        ) : (
          <List>
            {streams.map((s) => {
              const pct = s.size > 0 ? Math.min(100, (s.bytesServed / s.size) * 100) : 0;
              return (
                <ListItem
                  key={s.id}
                  secondaryAction={
                    <ButtonBase onClick={() => onOpenStream(s)} sx={{ bgcolor: 'primary.main', color: '#0b1020', borderRadius: 2, px: 2.5, fontWeight: 700 }}>
                      Play
                    </ButtonBase>
                  }
                >
                  <ListItemText
                    primary={s.filename || 'Stream'}
                    secondary={
                      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, alignItems: 'center' }}>
                        <Chip size="small" label="Live" color="primary" variant="outlined" />
                        <Chip size="small" label={fmtSpeed(s.bytesPerSec)} variant="outlined" />
                        <Chip size="small" label={`${pct.toFixed(1)}%`} variant="outlined" />
                      </Box>
                    }
                  />
                  <Typography variant="body2" color="text.secondary">
                    {s.bytesServed} / {s.size} bytes
                  </Typography>
                  <Box sx={{ width: '100%', mt: 1 }}>
                    <Box sx={{ height: 8, borderRadius: 99, background: 'action.hover', overflow: 'hidden' }}>
                      <Box sx={{ height: '100%', width: `${Math.max(0, Math.min(100, pct))}%`, bgcolor: 'primary.main', borderRadius: 99 }} />
                    </Box>
                  </Box>
                </ListItem>
              );
            })}
          </List>
        )}
      </Box>

      <Box>
        <Typography variant="h2" sx={{ fontSize: '0.74rem', textTransform: 'uppercase', letterSpacing: '0.09em', color: 'text.secondary', mb: 1.5, fontWeight: 700 }}>
          Recent
        </Typography>
        {recent.length === 0 ? (
          <Typography color="text.secondary">No recent plays yet.</Typography>
        ) : (
          <List>
            {recent.map((s) => (
              <ListItem
                key={s.hash}
                secondaryAction={
                  <ButtonBase onClick={() => onOpenStream({ id: s.hash, nzbHash: s.hash, filename: s.filename, size: s.size, start: 0, bytesServed: s.size, bytesPerSec: 0, openedAt: 0 })} sx={{ bgcolor: 'primary.main', color: '#0b1020', borderRadius: 2, px: 2.5, fontWeight: 700 }}>
                    Open
                  </ButtonBase>
                }
              >
                <ListItemText primary={s.filename} secondary={`Ready to resume · ${(s.size / 1024 / 1024).toFixed(0)} MB`} />
              </ListItem>
            ))}
          </List>
        )}
      </Box>
    </Stack>
  );
}
